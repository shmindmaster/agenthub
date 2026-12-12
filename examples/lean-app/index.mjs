import {createHash,randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {createRemoteJWKSet,jwtVerify} from 'jose';
import {BedrockRuntimeClient,ConverseStreamCommand} from '@aws-sdk/client-bedrock-runtime';
import {DynamoDBClient,UpdateItemCommand,PutItemCommand} from '@aws-sdk/client-dynamodb';
import {respond,Failure} from './core.mjs';

const env = process.env;
const db = new DynamoDBClient({maxAttempts:1});
const runtime = new BedrockRuntimeClient({maxAttempts:1});
const jwks = createRemoteJWKSet(new URL(env.JWT_ISSUER.replace(/\/$/,'')+'/.well-known/jwks.json'));
const digest = x => createHash('sha256').update(x).digest('hex');
const line = value => JSON.stringify(value)+'\n';
const TableName = env.TABLE_NAME;
const expiry = () => ({N:String(Math.floor(Date.now()/1000)+30*86400)});

export const handler = awslambda.streamifyResponse(async (event, raw, context) => {
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(),Math.max(1,context.getRemainingTimeInMillis()-3000));
  raw.once('close',()=>controller.abort());
  const start = statusCode => awslambda.HttpResponseStream.from(raw,{
    statusCode,headers:{'Content-Type':'application/x-ndjson','Cache-Control':'no-store'}
  });
  let started=false;
  try {
    if (event.rawPath !== '/api/ask' || event.requestContext.http.method !== 'POST') throw new Failure(404,'Unknown route');
    const token = /^Bearer (\S+)$/.exec(event.headers['x-app-authorization'] || '')?.[1];
    if (!token) throw new Failure(401,'Sign in required');
    const {payload} = await jwtVerify(token,jwks,{issuer:env.JWT_ISSUER,audience:env.JWT_AUDIENCE,
      algorithms:['RS256'],requiredClaims:['sub','exp']}).catch(()=>{throw new Failure(401,'Invalid session')});
    if (!String(payload.scope || '').split(' ').includes('demo:ask')) throw new Failure(403,'Scope required');
    const body = Buffer.from(event.body || '', event.isBase64Encoded?'base64':'utf8');
    if (body.length>4096 || digest(body)!==event.headers['x-amz-content-sha256']) throw new Failure(400,'Invalid payload');
    let input;
    try { input=JSON.parse(body.toString()); } catch { throw new Failure(400,'Invalid JSON'); }
    const day = new Date().toISOString().slice(0,10);
    const pk = {S:env.APP_ID+'#'+day};
    const reserve = async ({units,cap}) => {
      try {
        await db.send(new UpdateItemCommand({TableName,Key:{pk,sk:{S:'budget'}},
          UpdateExpression:'SET expires_at = :expiry ADD used_units :units',
          ConditionExpression:'attribute_not_exists(used_units) OR used_units <= :remaining',
          ExpressionAttributeValues:{':units':{N:String(units)},':remaining':{N:String(cap-units)},':expiry':expiry()}
        }),{abortSignal:controller.signal});
      } catch(error) {
        if (error.name==='ConditionalCheckFailedException') throw new Failure(429,'Daily allowance reached');
        throw error;
      }
    };
    const record = result => db.send(new PutItemCommand({TableName,Item:{
      pk,sk:{S:'usage#'+randomUUID()},expires_at:expiry(),subject:{S:digest(env.APP_ID+'#'+payload.sub)},
      outcome:{S:JSON.stringify(result)}
    }}));
    const invoke = async (request,abortSignal) =>
      (await runtime.send(new ConverseStreamCommand(request),{abortSignal})).stream;
    const generator = respond({input,env,reserve,invoke,record,signal:controller.signal});
    const first = await generator.next();
    started=true;
    await pipeline((async function* () {
      try {
        yield line(first.value);
        for await (const entry of generator) yield line(entry);
      } catch { yield line({error:'Response interrupted'}); }
      finally { await generator.return(); }
    })(),start(200),{signal:controller.signal});
  } catch(error) {
    if (!started) start(error instanceof Failure ? error.status : 503)
      .end(line({error:error instanceof Failure ? error.message : 'Service unavailable'}));
  } finally { clearTimeout(timer); controller.abort(); }
});
