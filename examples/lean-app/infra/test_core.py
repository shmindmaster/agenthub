"""Offline checks for the application hosting contract. Requires PyYAML."""
import unittest
from pathlib import Path
import yaml


class Loader(yaml.SafeLoader):
    pass


def intrinsic(loader, name, node):
    if isinstance(node, yaml.SequenceNode):
        return {name: loader.construct_sequence(node, deep=True)}
    return {name: loader.construct_scalar(node)}


Loader.add_multi_constructor("!", intrinsic)
TEMPLATE = yaml.load(Path(__file__).with_name("core.yaml").read_text(encoding="utf-8"), Loader)
RESOURCES = TEMPLATE["Resources"]


def props(name):
    return RESOURCES[name]["Properties"]


class CoreTests(unittest.TestCase):
    def test_private_origins(self):
        block = props("Assets")["PublicAccessBlockConfiguration"]
        self.assertEqual(len(block), 4)
        self.assertTrue(all(block.values()))
        config = props("Site")["DistributionConfig"]
        self.assertEqual(config["DefaultCacheBehavior"]["TargetOriginId"], "assets")
        origins = {o["Id"]: o for o in config["Origins"]}
        for origin, service in [("api", "lambda"), ("assets", "s3")]:
            control = origins[origin]["OriginAccessControlId"]["GetAtt"].split(".")[0]
            signing = props(control)["OriginAccessControlConfig"]
            self.assertEqual(signing["OriginAccessControlOriginType"], service)
            self.assertEqual(signing["SigningBehavior"], "always")
            self.assertEqual(signing["SigningProtocol"], "sigv4")
        statement, = props("AssetPolicy")["PolicyDocument"]["Statement"]
        self.assertEqual(statement["Action"], "s3:GetObject")
        self.assertEqual(statement["Principal"], {"Service": "cloudfront.amazonaws.com"})
        self.assertEqual(statement["Condition"]["StringEquals"]["AWS:SourceArn"], props("UrlPermission")["SourceArn"])

    def test_streams_are_uncached_and_scoped(self):
        route, = props("Site")["DistributionConfig"]["CacheBehaviors"]
        self.assertEqual(route["PathPattern"], "/api/*")
        self.assertEqual(route["TargetOriginId"], "api")
        self.assertEqual(route["CachePolicyId"], "4135ea2d-6df8-44a3-9df3-4b5a84be39ad")
        self.assertEqual(route["ViewerProtocolPolicy"], "https-only")
        headers = props(route["OriginRequestPolicyId"]["Ref"])["OriginRequestPolicyConfig"]["HeadersConfig"]
        self.assertEqual(headers["HeaderBehavior"], "whitelist")
        self.assertTrue({"x-app-authorization", "x-amz-content-sha256"} <= {h.lower() for h in headers["Headers"]})
        self.assertEqual(props("ApiUrl")["AuthType"], "AWS_IAM")
        self.assertEqual(props("ApiUrl")["InvokeMode"], "RESPONSE_STREAM")
        for name in ["UrlPermission", "InvokePermission"]:
            self.assertEqual(props(name)["Principal"], "cloudfront.amazonaws.com")
            self.assertTrue(props(name)["SourceArn"]["Sub"].endswith("distribution/${Site}"))
        self.assertTrue(props("InvokePermission")["InvokedViaFunctionUrl"])
        self.assertEqual(props("UrlPermission")["FunctionUrlAuthType"], "AWS_IAM")

    def test_bounded_storage_and_inference(self):
        self.assertEqual(props("Data")["BillingMode"], "PAY_PER_REQUEST")
        self.assertEqual([k["AttributeName"] for k in props("Data")["KeySchema"]], ["pk", "sk"])
        self.assertEqual(props("Data")["TimeToLiveSpecification"], {"AttributeName": "expires_at", "Enabled": True})
        self.assertEqual(RESOURCES["Data"]["DeletionPolicy"], "Retain")
        self.assertEqual(TEMPLATE["Parameters"]["MaxDailyUnits"]["Default"], 0)
        env = props("Api")["Environment"]["Variables"]
        for key in ["FAST_MODEL", "REASONING_MODEL", "MAX_DAILY_UNITS"]:
            self.assertEqual(env[key]["If"][0], "AllowInference")
        statement = props("ApiRole")["Policies"][0]["PolicyDocument"]["Statement"]
        self.assertEqual(len(statement), 3)
        self.assertEqual(statement[1]["Resource"], {"GetAtt": "Data.Arn"})
        condition, allow, deny = statement[2]["If"]
        self.assertEqual(condition, "AllowInference")
        self.assertEqual(allow["Resource"], {"Ref": "ModelResourceArns"})
        self.assertEqual(allow["Action"], "bedrock:InvokeModelWithResponseStream")
        self.assertEqual(deny, {"Ref": "AWS::NoValue"})


if __name__ == "__main__":
    unittest.main()
