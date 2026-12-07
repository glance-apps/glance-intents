import { z } from 'zod';

import { SOURCE_ENTITY_KINDS, type SourceEntityKind } from '../../constants/index.js';

const isoDateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, {
  message: 'expected YYYY-MM-DD',
});

const isoDateOrDateTime = z.union([
  z.string().datetime({ offset: true }),
  isoDateOnly,
]);

const priorityStringValues = ['none', 'low', 'medium', 'high'] as const;
const PrioritySchema = z.union([
  z.number().int().min(0).max(3),
  z.string().refine(
    (v) => (priorityStringValues as readonly string[]).includes(v.toLowerCase()),
    { message: `expected one of: ${priorityStringValues.join(', ')} (case-insensitive)` },
  ),
]);

// Reverse-DNS app identifier. Forward-compatible: accepts any string of the
// shape `lower.dotted.path`, not just the known SOURCE_APPS values, so third-
// party emitters and future GLANCE apps validate without a schema bump.
const sourceAppPattern = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

const sourceEntityKinds = Object.values(SOURCE_ENTITY_KINDS) as [
  SourceEntityKind,
  ...SourceEntityKind[],
];

export const CreateSchema = z
  .object({
    title: z.string().min(1),
    due: isoDateOrDateTime.optional(),
    duration: z.number().int().positive().optional(),
    all_day: z.boolean().optional(),
    deadline: isoDateOnly.optional(),
    tags: z.string().optional(),
    priority: PrioritySchema.optional(),
    notes: z.string().optional(),
    project: z.string().optional(),
    recurring: z.string().min(1).optional(),
    source_app: z.string().regex(sourceAppPattern).optional(),
    source_entity_id: z.string().min(1).optional(),
    assigned_user_ids: z.array(z.string()).optional(),
    entity_type: z.string().min(1).optional(),
    // Protocol feature `create.source_entity_kind`: what source_entity_id names.
    source_entity_kind: z.enum(sourceEntityKinds).optional(),
  })
  .strict()
  // `duration` is accepted with a timed `due`, a date-only `due`, or no `due`
  // (protocol feature `create.duration_untimed`). Before 1.6.0 it required a
  // timed `due`, so a sender only sends it untimed once every receiver has
  // announced the feature.
  .refine((data) => data.source_entity_kind === undefined || !!data.source_entity_id, {
    message: 'source_entity_kind requires source_entity_id',
    path: ['source_entity_kind'],
  })
  .refine((data) => data.source_entity_id === undefined || !!data.source_app, {
    message: 'source_entity_id requires source_app',
    path: ['source_entity_id'],
  });

export type CreatePayload = z.infer<typeof CreateSchema>;
