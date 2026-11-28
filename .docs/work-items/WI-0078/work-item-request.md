# Limit sdlc work-item list title output to 50 char

# Details

Max this configurable via our ~/.sdlc/config.json:listTitleMaxLength configuration value defaulting to 50 characters.
The goal is to prevent line wrapping in the terminal. As part of this ticket we can also drop the work-item.json link
since we follow conventions so well (as well as the work-item-request.md link). Ideally we can compute the terminal
width when rendering output to ensure we put as much on the screen as possible. IFF we can do this, then we don't
require a configuration value or a default value at all and we can rely on terminal width math to prevent line
wrapping, which is the real goal of this work item. No line wrapping in sdlc work-item list output. Booyah