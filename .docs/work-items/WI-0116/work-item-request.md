# Improve resumability of claude agents

# Details

right now claude agents take a claim against a work item/stage and when we kill claude we end up
releasing and we can resume but it seems like it doesn't pick up exactly where it left off.

Perform research into how we can improve resumability so we don't lose work when suddenly killing
an agent, ideally rehydrating the conversation to make use of token caching would be the best
solution