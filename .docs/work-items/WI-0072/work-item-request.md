# Add priority to work-item.json/work-item-request.md

# Details

We need to formalize/standardize the markdown schema required for work-item-request.md.
It supports a title, request, and with this work item, a priority. We can use yaml
frontmatter for title and priority and the body of the markdown can be the request body.
We require some form of schema documentation along w/ some validation. sdlc work-item new
should have a default priority to medium but support high/urgent priorities as well as low/nit.