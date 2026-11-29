# Update work-item summary output

# Details

We need sdlc work-item summary to provide summary information, such as status, a task listing, and
we can keep the work-item-request.md body as well, but the header information should include the
following:

work-item.json: title, description
task listing table w/ type & title & status

The intent is for this command to provide quick information about what the work item
is for, its current status of the work item and the status of its tasks.

Ensure this continues to work with --json as well