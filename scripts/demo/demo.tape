Output "/demo.gif"
Set Shell bash
Set FontSize 20
Set Width 960
Set Height 600
Set Padding 20
Set Theme "Catppuccin Mocha"
Set TypingSpeed 40ms

Hide
Type "PS1='\[\e[1;32m\]\W\[\e[0m\] $ '; clear" Enter
Show

Type "cat .workler" Enter
Sleep 2.5s
Type "workler add login-page" Enter
Wait+Screen /path .*login-page/
Sleep 3s

Hide
Type "clear" Enter
Show
Type "workler add fix-header" Enter
Wait+Screen /path .*fix-header/
Sleep 1s
Type "echo '// new' >> .workspaces/login-page/build.js" Enter
Sleep 300ms
Type "workler status" Enter
Sleep 3s

Hide
Type "clear" Enter
Show
Type "workler remove fix-header" Enter
Sleep 1.5s
Type "workler remove login-page" Enter
Sleep 4s
