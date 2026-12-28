# Shell profile for the demo terminals: a short prompt without the checkout path.
unset NO_COLOR
export FORCE_COLOR=1
__where() { local top; top=$(git rev-parse --show-toplevel 2>/dev/null); printf '~/dev/paseo%s' "${PWD#"$top"}"; }
PROMPT_COMMAND='printf "\e]0;%s\a" "${DEMO_TITLE:-bash}"'
PS1='\[\e[32m\]devbox\[\e[0m\]:\[\e[34m\]$(__where)\[\e[0m\]$ '
clear
