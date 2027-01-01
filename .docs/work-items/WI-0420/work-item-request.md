---
title: Move .docs/human-questions to .docs/questions
priority: medium
authoredBy: michael
fromRepository: sdlc
---

# Details

We don't want to call these human questions anymore. We require a different identifier, while
supporting the old HQ-, let's use QUEST-NNNN [ensure N is variable and supports more than 4 but doesn't
require all to be serialized, so it can grow unbounded. We need to ensure our documentation is
consistent and remove references to human questions and replace it with simply questions