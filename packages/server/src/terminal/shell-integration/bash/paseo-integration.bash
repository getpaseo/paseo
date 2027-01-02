# Loaded with --rcfile, in place of the user's ~/.bashrc.
if [ -f ~/.bashrc ]; then
  . ~/.bashrc
fi

# Reports the exit status of what just ran. No prompt shows while a command runs, so every prompt
# after the first one means that a command ended.
_paseo_prompt_command() {
  local command_status=$?
  if [ -n "${_PASEO_BASH_PROMPTED-}" ]; then
    printf '\033]633;D;%s\007' "$command_status"
  fi
  _PASEO_BASH_PROMPTED=1
  return "$command_status"
}

# First, to read the status before the user's own prompt command, which then sees it unchanged.
# Quiet, because a nested shell can inherit an exported PROMPT_COMMAND without this function.
PROMPT_COMMAND="_paseo_prompt_command 2>/dev/null${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
