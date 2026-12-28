# Agent chat example

A screen with the host's agents on the left and the selected agent's chat on the right, rendered
with `AgentChat` from `@getpaseo/plugin/client/ui`. Switch between the plain message box
(`composer={{ controls: "none" }}`), the agent tab's composer, and the chat with no composer.

On a phone the list and then the chosen chat fill the screen; the host's back button leaves it.
In an app older than `AgentChat`, where it is undefined, the screen offers **Open agent** instead.
