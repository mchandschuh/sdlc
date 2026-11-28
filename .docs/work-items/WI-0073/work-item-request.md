# Update agents to work in priority/dependency order

# Details

Right now agents mostly work in numeric work item order while respectings dependsOn data.
We want to update how we populate our queue to respect a work item's priority, defined in
WI-0072. This work item depends on WI-0072 and requires improvements in how we dispatch/queue work
items. Review the sdlc work-item next process and provide updates to incorporate priority
into that deterministic processing