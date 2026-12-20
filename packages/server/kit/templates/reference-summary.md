---
document: <doc-id> # lowercase, also the folder name
title: <Title as on the document>
version: <version or date of the document>
original: original/<file name> # as provided, never modified
converted: <doc-id>.md # text conversion read by agents
shared: false # true only when the licence allows committing the conversion
projects: [<project id>]
summary_date: <yyyy-mm-dd>
author: agent (<model's real name, or unknown>)
last_edit: <computer user> (<model's real name, or unknown>) # who changed the sheet last: whoami, and the model
status: draft # draft | reviewed
---

# <Title> — summary

## What it is

Who publishes it, what it specifies, and for whom. Three to five lines.

## Section map

Where to look in `<doc-id>.md`. One line per section that matters, with its number as in the
document:

| Section | Title | What it covers |
| ------- | ----- | -------------- |

## Key terms

| Term | Meaning | Section |
| ---- | ------- | ------- |

## Conversion notes

Tables, figures or sections that the conversion lost or garbled, so a reader goes back to the
original for them.
