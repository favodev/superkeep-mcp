// Ready-made tasks the user can pick from the client's prompt menu.
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

const user = (text: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] });

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'weekly-review',
    {
      title: 'Weekly review',
      description: 'Summarize what changed in Keep recently: new ideas, open tasks, what got done',
      argsSchema: z.object({ days: z.string().optional().describe('How many days back (default 7)') }),
    },
    ({ days }) =>
      user(
        `Review my Google Keep for the last ${Number(days) > 0 ? Number(days) : 7} days. Use keep_search with updated_after to find the notes, and keep_get for the ones worth reading in full. Give me: what is new, open checklist items that look urgent, what got done, and anything that seems forgotten. Answer in my language. Do not change anything.`,
      ),
  );

  server.registerPrompt(
    'tidy-labels',
    { title: 'Tidy labels', description: 'Propose a cleaner label scheme: merge duplicates, label unlabelled notes' },
    () =>
      user(
        'Look at my Google Keep labels with keep_overview and propose a cleaner scheme: near-duplicate labels to merge, unused labels to delete, and labels for notes that have none (keep_search with no_labels: true). Show the plan as a table and wait for my OK before changing anything; then apply it with keep_delete_label (merge_into) and keep_update.',
      ),
  );

  server.registerPrompt(
    'extract-todos',
    {
      title: 'Extract to-dos',
      description: 'Collect pending tasks scattered across notes into one checklist',
      argsSchema: z.object({ label: z.string().optional().describe('Only notes with this label') }),
    },
    ({ label }) =>
      user(
        `Find the pending tasks in my Google Keep${label ? ` notes labelled "${label}"` : ''}: unchecked checklist items and sentences in text notes that read like a to-do. List them grouped by note, without duplicates. Then ask whether I want them in a new checklist; if I agree, create it with keep_create.`,
      ),
  );

  server.registerPrompt(
    'shopping-list',
    {
      title: 'Shopping list',
      description: 'Merge shopping lists, remove duplicates and group items by aisle',
      argsSchema: z.object({ list: z.string().optional().describe('Title of the list to tidy (default: find shopping lists)') }),
    },
    ({ list }) =>
      user(
        `${list ? `Open my Google Keep list "${list}"` : 'Find my shopping lists in Google Keep (keep_search with kind: "list")'}. Propose a tidy version: duplicates merged, checked items removed, the rest grouped by supermarket aisle in my language. Show it and wait for my OK; then apply it with keep_remove_items, keep_add_items and keep_update_items (move) on the same list, so collaborators keep it.`,
      ),
  );

  server.registerPrompt(
    'clean-up',
    { title: 'Clean up Keep', description: 'Find empty notes, duplicates and old notes worth archiving' },
    () =>
      user(
        'Help me clean up Google Keep. Find empty notes, notes that duplicate each other, and notes not edited in over a year that could be archived. Show a short report with ids and wait for my OK. Then archive or trash (keep_update) only what I approve. Never delete forever.',
      ),
  );
}
