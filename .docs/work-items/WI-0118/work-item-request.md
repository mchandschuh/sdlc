# Reduce git hook noise

# Details

The response from all git hooks should only include required findings and no other information.

We want to greatly minimize the response size of our git hooks on success. The agent
doesn't need all the additional information currently provided via our commit related hooks