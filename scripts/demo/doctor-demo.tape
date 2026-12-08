# Terminal recording for the README, rendered by scripts/demo/render-demo.sh on
# E2B with charmbracelet VHS. The hidden setup points HOME at the synthetic demo
# home and aliases `npx @shmindmaster/agenthub` to the local checkout, so the
# recording shows this repository's current doctor output without a publish.
#
# Environment (set by render-demo.sh): AGENTHUB_REPO, AGENTHUB_DEMO_HOME.

Output docs/assets/doctor-demo.gif

Set Shell "bash"
Set FontFamily "JetBrains Mono"
Set FontSize 14
Set Width 1200
Set Height 1180
Set Padding 22
Set Theme "Catppuccin Mocha"
Set TypingSpeed 45ms
Set Framerate 12

Hide
Type `export HOME="$AGENTHUB_DEMO_HOME" PATH="$AGENTHUB_DEMO_HOME/bin:$PATH"; unset XDG_CONFIG_HOME XDG_DATA_HOME; cd ~` Enter
Type `npx() { shift; node "$AGENTHUB_REPO/scripts/agenthub-cli.mjs" "$@"; }` Enter
Type `PS1='\[\e[1;32m\]$\[\e[0m\] '` Enter
Type "clear" Enter
Sleep 300ms
Show

Sleep 700ms
Type "npx @shmindmaster/agenthub doctor"
Sleep 600ms
Enter
Sleep 11s
