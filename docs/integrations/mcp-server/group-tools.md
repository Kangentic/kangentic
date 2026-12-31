---
type: Reference
title: Group tools
description: "The left panel's project groups over MCP: create, rename, reorder and delete a group, how a group is named, and the user's yes a delete needs."
tags: [mcp, projects, groups]
sources:
  - resource: src/main/agent/mcp-http/group-tools.ts
  - resource: src/main/agent/mcp-http/left-panel-order.ts
  - resource: src/main/db/repositories/project-group-repository.ts
---
# Group tools

A group collects projects in the left panel. It is never a target for a task: a tool given a
group's name as `project` refuses and lists the group's projects. Put a project in a group with
[kangentic_update_project](project-tools.md#kangentic_update_project), or with `group` on
[kangentic_register_project](project-tools.md#kangentic_register_project).

A group is named by name, ignoring case, or by id. The left panel lets two groups share a name, and
then a tool asks for the id. The tools never make two alike. A paired phone cannot call them.

## kangentic_create_group

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | string | Yes | Name of the new group. |

## kangentic_update_group

Rename a group, or move it among the groups.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `group` | string | Yes | Name or id of the group. |
| `name` | string | No | New name. |
| `position` | number | No | New place, 1 for the first. Pass `name`, `position` or both. |

## kangentic_delete_group

Delete a group. Its projects stay, ungrouped, and nothing in them changes. It needs the user's yes,
read the same way as for [kangentic_delete_board](board-tools.md#kangentic_delete_board).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `group` | string | Yes | Name or id of the group. |
