# Add work-item list status/limit filtering

## Details

sdlc work-item list --work-item <id> --limit <number> --status <status-value-1> --status <status-value-2> --search <str> --sort {asc|desc}


Limit total results to --limit <number>

When --status provided, only include work item's with the specified status(es)
When --search is provided, perform a direct string search of all the content under the work item directory
when --sort is provided, ensure we sort -and then- take the first --limit <number> work items