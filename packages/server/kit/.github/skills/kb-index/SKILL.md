---
name: kb-index
description: Rebuild the project index in AGENTS.md and the system map from the project sheets. Use after adding or changing a project sheet, or to resolve a merge conflict in AGENTS.md or system-map.md.
---

Rebuild the generated parts of the knowledge base with the script; no model is needed. Never edit
them by hand, and resolve a merge conflict in them by running the script again.

```
node <base>/scripts/build-index.mjs
```

It reads every `projects/*/overview.md` (front matter and "Dependencies") and `root` in
`locations.yaml`, rewrites what lies between the markers of `AGENTS.md` (index, clones, who calls
whom) and of `system-map.md` (diagram, table, libraries), and prints what changed.

It also lists "To check": links that only one of two documented projects states. For each one about
the project you are working on, open the code and fix the sheet that is wrong, then run the script
again (a class nothing calls is not a link: remove the line). Leave the other ones to the user and
name them.

Report what changed in one or two lines. Do not commit on your own unless a workflow that called
you does.
