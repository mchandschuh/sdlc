# Remove baseline and other base commit fields in schemas/*

## Requirements

We're not receiving noticeable benefit from tracking the baseline commit information,
but we continue to see blockers and other complexities arising from tracking this
information and attempting to keep it correct.

Evaluate removing it, and if sdlc-planner agrees that it can be safely removed,
create a full work-item.json and tasks to accomplish the transition.

If sdlc-planner thinks its unsafe to remove baseline commit, have it report to the
user the reasons its unsafe for user confirmation/next steps.
