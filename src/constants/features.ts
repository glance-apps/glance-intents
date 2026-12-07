// Protocol features: named, independent relaxations of what a receiver
// accepts. A receiver announces the features its schemas accept (see
// `beginReceive`); a sender uses a feature in an intent only when every
// receiver that has announced recently lists it (see `featuresAvailable`).
//
// The package owns this list so a feature name means one thing everywhere.
// Names are never reused or repurposed.
export const PROTOCOL_FEATURES = {
  // An optional `source_entity_kind` ("chore" | "person" | "date") on a create.
  CREATE_SOURCE_ENTITY_KIND: 'create.source_entity_kind',
  // `duration` on a create with a date-only `due` or no `due`.
  CREATE_DURATION_UNTIMED: 'create.duration_untimed',
} as const;

export type ProtocolFeature = (typeof PROTOCOL_FEATURES)[keyof typeof PROTOCOL_FEATURES];

// The features this version of the package's schemas accept. This is what a
// receiving device announces, so it must only ever list a feature once the
// schemas in this same version accept it.
export const ACCEPTED_FEATURES: readonly ProtocolFeature[] = Object.freeze([
  PROTOCOL_FEATURES.CREATE_SOURCE_ENTITY_KIND,
  PROTOCOL_FEATURES.CREATE_DURATION_UNTIMED,
]);

// The kind of thing a create's `source_entity_id` names in the source app.
export const SOURCE_ENTITY_KINDS = {
  CHORE: 'chore',
  PERSON: 'person',
  DATE: 'date',
} as const;

export type SourceEntityKind = (typeof SOURCE_ENTITY_KINDS)[keyof typeof SOURCE_ENTITY_KINDS];
