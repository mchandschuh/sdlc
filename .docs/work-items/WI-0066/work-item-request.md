# Clean up early work items in implemented state

NOTE: This work item is overcome by events. The work items that were marked as implemented
have been manually editted to complete. This work-item can be closed as complete.

Steps:
1. Create work-item.json w/ zero requirements
2. Transition status to complete 

# Details

Some early work items are already completed but in an 'implemented' state. We should update them to the completed state. This 'may' require updating their schema versions as well
to ensure they pass sdlc work-item validate. They should not require additional code changes, we simply need them to be marked completed so Next work item: WI-0001  implemented  Prepare the sdlc app plumbing doesn't report WI-0001 for example
