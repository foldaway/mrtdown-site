import {
  AffectedEntityFacilityKindSchema,
  CauseDisruptionSchema,
  CauseInfraSchema,
  CauseMaintenanceSchema,
  type Evidence,
  type EvidenceRender,
  EvidenceTypeSchema,
  FacilityEffectKindSchema,
  type ImpactEvent,
  IssueTypeSchema,
  type Line,
  LineTypeSchema,
  type OperatingHours,
  type Service,
  ServiceEffectKindSchema,
  ServiceScopeTypeSchema,
  type Station,
  type StationLayoutExit,
  type StationLayoutExitSourceId,
  type StationLayoutPlatform,
  StationLayoutPlatformBoardingStatusSchema,
  StationStructureTypeSchema,
  type Translations,
  type TranslationsMeta,
} from '@mrtdown/core';
import { IngestContentCrowdReportEffects } from '@mrtdown/ingest-contracts';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  foreignKey,
  geometry,
  index,
  integer,
  interval,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { enumToPgEnum, timestampColumns } from './columns.helpers.js';

export {
  combinedDepartureMembershipsTable,
  combinedDepartureOccurrencesTable,
  scheduledDepartureDaysTable,
  scheduledDepartureOccurrencesTable,
  scheduledDepartureProjectionsTable,
  scheduledDepartureScopesTable,
} from './scheduledDepartures.schema.js';
export { scheduledTimetablesTable } from './scheduledTimetables.schema.js';

/*
 * Pull staging (`*_next`): snapshot of manifest data between workflow steps.
 * Spreads below pair staging with live tables so column definitions stay in sync.
 * Staging has no FKs; nested data is JSONB where live uses child tables.
 */

/** Shared by `operators` and `operators_next` (same logical fields). */
const operatorEntitySharedColumns = {
  name: jsonb('name').$type<Translations>().notNull(),
  founded_at: date('founded_at').notNull(),
  url: text('url'),
  hash: text('hash').notNull(),
};

/** Shared by `towns` / `towns_next` and `landmarks` / `landmarks_next`. */
const translationsNamedEntitySharedColumns = {
  name: jsonb('name').$type<Translations>().notNull(),
  hash: text('hash').notNull(),
};

/** Shared name + hash for `stations` / `stations_next`. */
const stationNameHashSharedColumns = {
  name: jsonb('name').$type<Translations>().notNull(),
  hash: text('hash').notNull(),
};

type StationPlatform = StationLayoutPlatform;
type StationExit = StationLayoutExit;

/** PostGIS point (SRID 4326) — shared by `stations` and `stations_next`. */
const stationGeoColumn = {
  geo: geometry('geo', { type: 'point', srid: 4326 }).notNull(),
};

/** Only on `stations_next` (plus shared `geo`). */
const stationStagingExtraColumns = {
  ...stationGeoColumn,
  town_id: text('town_id').notNull(),
  station_codes: jsonb('station_codes')
    .$type<Station['stationCodes']>()
    .notNull(),
  landmark_ids: jsonb('landmark_ids').$type<string[]>().notNull(),
  first_last_train:
    jsonb('first_last_train').$type<Station['firstLastTrain']>(),
  layout_exit_source_id: text(
    'layout_exit_source_id',
  ).$type<StationLayoutExitSourceId | null>(),
  layout_exits: jsonb('layout_exits')
    .$type<StationExit[]>()
    .notNull()
    .default([]),
  layout_platforms: jsonb('layout_platforms')
    .$type<StationPlatform[]>()
    .notNull(),
};

/** Shared by `services` and `services_next`. */
const serviceEntitySharedColumns = {
  name: jsonb('name').$type<Translations>().notNull(),
  group_id: text('group_id'),
  hash: text('hash').notNull(),
};

/** Only on `services_next`. */
const servicesStagingExtraColumns = {
  line_id: text('line_id').notNull(),
  revisions: jsonb('revisions').$type<Service['revisions']>().notNull(),
};

/** Only on `issues_next`. */
const issuesStagingExtraColumns = {
  evidences: jsonb('evidences').$type<Evidence[]>().notNull(),
  impact_events: jsonb('impact_events').$type<ImpactEvent[]>().notNull(),
};

/** Only on `lines_next` — live `lines` stores operators in `line_operators`. */
const linesStagingExtraColumns = {
  operators: jsonb('operators').$type<Line['operators']>().notNull(),
  service_groups: jsonb('service_groups')
    .$type<NonNullable<Line['serviceGroups']>>()
    .notNull()
    .default([]),
};

export const metadataTable = pgTable('metadata', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const workflowLeasesTable = pgTable('workflow_leases', {
  key: text('key').primaryKey(),
  owner: text('owner').notNull(),
  expires_at: timestamp('expires_at', {
    withTimezone: true,
    mode: 'string',
  }).notNull(),
});

/** Staging for pull workflow — no FKs; JSONB holds nested child data. */
export const operatorsNextTable = pgTable('operators_next', {
  id: text('id').primaryKey(),
  ...operatorEntitySharedColumns,
});

export const townsNextTable = pgTable('towns_next', {
  id: text('id').primaryKey(),
  ...translationsNamedEntitySharedColumns,
});

export const landmarksNextTable = pgTable('landmarks_next', {
  id: text('id').primaryKey(),
  ...translationsNamedEntitySharedColumns,
});

export const stationsNextTable = pgTable(
  'stations_next',
  {
    id: text('id').primaryKey(),
    ...stationNameHashSharedColumns,
    ...stationStagingExtraColumns,
  },
  (table) => {
    return [index('stations_next_geo_idx').using('gist', table.geo)];
  },
);

export const servicesNextTable = pgTable('services_next', {
  id: text('id').primaryKey(),
  ...serviceEntitySharedColumns,
  ...servicesStagingExtraColumns,
});

// Entity Type: PublicHoliday
export const publicHolidaysTable = pgTable('public_holidays', {
  id: text('id').primaryKey(),
  date: date('date').notNull(),
  holiday_name: text('holiday_name').notNull(),
  hash: text('hash').notNull(),
  ...timestampColumns,
});

export const crowdReportEffectEnum = pgEnum(
  'crowd_report_effect',
  IngestContentCrowdReportEffects,
);

export const crowdArrivalReportStatusEnum = pgEnum(
  'crowd_arrival_report_status',
  ['accepted', 'rejected'],
);

// Station arrival reports stay separate from disruption evidence and dispatch.
export const crowdArrivalReportsTable = pgTable(
  'crowd_arrival_reports',
  {
    id: text('id').primaryKey(),
    station_id: text('station_id')
      .references(() => stationsTable.id)
      .notNull(),
    service_id: text('service_id')
      .references(() => servicesTable.id)
      .notNull(),
    // Preserve the branch accepted at submission; older rows stay unknown.
    destination_station_id: text('destination_station_id'),
    reported_at: timestamp('reported_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    minutes_to_arrival: integer('minutes_to_arrival').notNull(),
    status: crowdArrivalReportStatusEnum().notNull().default('accepted'),
    reporter_hash: text('reporter_hash').notNull(),
    ...timestampColumns,
  },
  (table) => [
    index('crowd_arrival_reports_station_service_reported_at_idx').using(
      'btree',
      table.station_id.asc(),
      table.service_id.asc(),
      table.reported_at.desc(),
    ),
    index('crowd_arrival_reports_reporter_created_at_idx').using(
      'btree',
      table.reporter_hash.asc(),
      table.created_at.desc(),
    ),
    check(
      'crowd_arrival_reports_minutes_to_arrival_check',
      sql`${table.minutes_to_arrival} >= 0 and ${table.minutes_to_arrival} <= 30`,
    ),
  ],
);

export const crowdReportStatusEnum = pgEnum('crowd_report_status', [
  'pending',
  'accepted',
  'rejected',
  'duplicate',
  'dispatched',
]);

export const crowdReportClusterStatusEnum = pgEnum(
  'crowd_report_cluster_status',
  ['pending', 'accepted', 'rejected', 'dispatched'],
);

export const crowdReportClustersTable = pgTable(
  'crowd_report_clusters',
  {
    id: text('id').primaryKey(),
    effect: crowdReportEffectEnum(),
    window_start_at: timestamp('window_start_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    window_end_at: timestamp('window_end_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    report_count: integer('report_count').notNull().default(0),
    status: crowdReportClusterStatusEnum().notNull().default('pending'),
    dispatched_at: timestamp('dispatched_at', {
      withTimezone: true,
      mode: 'string',
    }),
    ...timestampColumns,
  },
  (table) => {
    return [
      index('crowd_report_clusters_status_idx').on(table.status),
      index('crowd_report_clusters_window_start_at_idx').using(
        'btree',
        table.window_start_at.asc(),
      ),
    ];
  },
);

// Clusters carry affected-area scope through line/station joins; do not treat a
// cluster as displayable or dispatchable unless at least one join exists.
export const crowdReportClusterLinesTable = pgTable(
  'crowd_report_cluster_lines',
  {
    cluster_id: text('cluster_id')
      .references(() => crowdReportClustersTable.id, { onDelete: 'cascade' })
      .notNull(),
    line_id: text('line_id')
      .references(() => linesTable.id)
      .notNull(),
  },
  (table) => {
    return [
      primaryKey({ columns: [table.cluster_id, table.line_id] }),
      index('crowd_report_cluster_lines_line_id_idx').on(table.line_id),
    ];
  },
);

export const crowdReportClusterStationsTable = pgTable(
  'crowd_report_cluster_stations',
  {
    cluster_id: text('cluster_id')
      .references(() => crowdReportClustersTable.id, { onDelete: 'cascade' })
      .notNull(),
    station_id: text('station_id')
      .references(() => stationsTable.id)
      .notNull(),
  },
  (table) => {
    return [
      primaryKey({ columns: [table.cluster_id, table.station_id] }),
      index('crowd_report_cluster_stations_station_id_idx').on(
        table.station_id,
      ),
    ];
  },
);

export const crowdReportsTable = pgTable(
  'crowd_reports',
  {
    id: text('id').primaryKey(),
    observed_at: timestamp('observed_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    direction_text: text('direction_text'),
    effect: crowdReportEffectEnum(),
    delay_minutes: integer('delay_minutes'),
    still_happening: boolean('still_happening'),
    text: text('text').notNull(),
    status: crowdReportStatusEnum().notNull().default('pending'),
    cluster_id: text('cluster_id').references(
      () => crowdReportClustersTable.id,
    ),
    duplicate_of_id: text('duplicate_of_id').references(
      (): AnyPgColumn => crowdReportsTable.id,
      { onDelete: 'set null' },
    ),
    dispatched_at: timestamp('dispatched_at', {
      withTimezone: true,
      mode: 'string',
    }),
    dispatch_payload: jsonb('dispatch_payload').$type<unknown>(),
    dispatch_error: text('dispatch_error'),
    producer: text('producer').notNull().default('public'),
    external_report_id: text('external_report_id'),
    source_url: text('source_url'),
    request_payload_digest: text('request_payload_digest'),
    ...timestampColumns,
  },
  (table) => {
    return [
      index('crowd_reports_observed_at_idx').using(
        'btree',
        table.observed_at.desc(),
      ),
      index('crowd_reports_status_idx').on(table.status),
      index('crowd_reports_cluster_id_idx').on(table.cluster_id),
      index('crowd_reports_duplicate_of_id_idx').on(table.duplicate_of_id),
      uniqueIndex('crowd_reports_producer_external_report_id_uidx').on(
        table.producer,
        table.external_report_id,
      ),
      check(
        'crowd_reports_delay_minutes_check',
        sql`${table.delay_minutes} is null or (${table.delay_minutes} >= 0 and ${table.delay_minutes} <= 180)`,
      ),
    ];
  },
);

export const crowdReportLinesTable = pgTable(
  'crowd_report_lines',
  {
    report_id: text('report_id')
      .references(() => crowdReportsTable.id, { onDelete: 'cascade' })
      .notNull(),
    line_id: text('line_id')
      .references(() => linesTable.id)
      .notNull(),
  },
  (table) => {
    return [
      primaryKey({ columns: [table.report_id, table.line_id] }),
      index('crowd_report_lines_line_id_idx').on(table.line_id),
    ];
  },
);

export const crowdReportStationsTable = pgTable(
  'crowd_report_stations',
  {
    report_id: text('report_id')
      .references(() => crowdReportsTable.id, { onDelete: 'cascade' })
      .notNull(),
    station_id: text('station_id')
      .references(() => stationsTable.id)
      .notNull(),
  },
  (table) => {
    return [
      primaryKey({ columns: [table.report_id, table.station_id] }),
      index('crowd_report_stations_station_id_idx').on(table.station_id),
    ];
  },
);

export const crowdReportModerationEventsTable = pgTable(
  'crowd_report_moderation_events',
  {
    id: text('id').primaryKey(),
    report_id: text('report_id')
      .references(() => crowdReportsTable.id, { onDelete: 'cascade' })
      .notNull(),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    note: text('note'),
    created_at: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => {
    return [
      index('crowd_report_moderation_events_report_id_idx').on(table.report_id),
      index('crowd_report_moderation_events_created_at_idx').using(
        'btree',
        table.created_at.desc(),
      ),
    ];
  },
);

export const crowdReportRateLimitsTable = pgTable(
  'crowd_report_rate_limits',
  {
    ip_hash: text('ip_hash').notNull(),
    bucket_start_at: timestamp('bucket_start_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    submission_count: integer('submission_count').notNull().default(0),
    client_fingerprint_hash: text('client_fingerprint_hash'),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.ip_hash, table.bucket_start_at] }),
      index('crowd_report_rate_limits_bucket_start_at_idx').using(
        'btree',
        table.bucket_start_at.desc(),
      ),
    ];
  },
);

export const crowdReportAbuseEventsTable = pgTable(
  'crowd_report_abuse_events',
  {
    id: text('id').primaryKey(),
    report_id: text('report_id').references(() => crowdReportsTable.id, {
      onDelete: 'cascade',
    }),
    ip_hash: text('ip_hash').notNull(),
    user_agent_hash: text('user_agent_hash'),
    client_fingerprint_hash: text('client_fingerprint_hash'),
    turnstile_token_hash: text('turnstile_token_hash'),
    turnstile_outcome: text('turnstile_outcome').notNull(),
    rate_limit_bucket_start_at: timestamp('rate_limit_bucket_start_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => {
    return [
      index('crowd_report_abuse_events_report_id_idx').on(table.report_id),
      index('crowd_report_abuse_events_ip_hash_created_at_idx').on(
        table.ip_hash,
        table.created_at,
      ),
    ];
  },
);

// Entity Type: Town
export const townsTable = pgTable('towns', {
  id: text('id').primaryKey(),
  ...translationsNamedEntitySharedColumns,
  ...timestampColumns,
});

// Entity Type: Landmark
export const landmarksTable = pgTable('landmarks', {
  id: text('id').primaryKey(),
  ...translationsNamedEntitySharedColumns,
  ...timestampColumns,
});

// Entity Type: Operator
export const operatorsTable = pgTable('operators', {
  id: text('id').primaryKey(),
  ...operatorEntitySharedColumns,
  ...timestampColumns,
});

// Entity Type: Station
export const stationsTable = pgTable(
  'stations',
  {
    id: text('id').primaryKey(),
    ...stationNameHashSharedColumns,
    ...stationGeoColumn,
    townId: text('town_id')
      .references(() => townsTable.id)
      .notNull(),
    first_last_train:
      jsonb('first_last_train').$type<Station['firstLastTrain']>(),
    ...timestampColumns,
  },
  (table) => {
    return [index('stations_geo_idx').using('gist', table.geo)];
  },
);

export const lineTypeEnum = pgEnum(
  'line_type',
  enumToPgEnum(LineTypeSchema.enum),
);

/**
 * Shared by `lines` and `lines_next`.
 * Live also uses `line_operators`; staging embeds `operators` JSON on `lines_next` only.
 */
export const lineEntitySharedColumns = {
  name: jsonb('name').$type<Translations>().notNull(),
  type: lineTypeEnum().notNull(),
  color: text('color').notNull(),
  started_at: date('started_at', { mode: 'string' }),
  platform_door_count: integer('platform_door_count'),
  train_car_counts: jsonb('train_car_counts')
    .$type<Line['trainCarCounts']>()
    .notNull()
    .default([]),
  ended_at: date('ended_at', { mode: 'string' }),
  operating_hours: jsonb('operating_hours').$type<OperatingHours>(),
  hash: text('hash').notNull(),
};

export const linesNextTable = pgTable('lines_next', {
  id: text('id').primaryKey(),
  ...lineEntitySharedColumns,
  ...linesStagingExtraColumns,
});

// Entity Type: Line
export const linesTable = pgTable('lines', {
  id: text('id').primaryKey(),
  ...lineEntitySharedColumns,
  ...timestampColumns,
});

export const lineServiceGroupsTable = pgTable(
  'line_service_groups',
  {
    line_id: text('line_id')
      .references(() => linesTable.id, { onDelete: 'cascade' })
      .notNull(),
    id: text('id').notNull(),
    name: jsonb('name')
      .$type<NonNullable<Line['serviceGroups']>[number]['name']>()
      .notNull(),
    sort_order: integer('sort_order').notNull(),
    hash: text('hash').notNull(),
    ...timestampColumns,
  },
  (table) => [
    primaryKey({ columns: [table.line_id, table.id] }),
    index('line_service_groups_line_sort_idx').on(
      table.line_id,
      table.sort_order,
    ),
  ],
);

// Normalized Entity Field: Line.operators
export const lineOperatorsTable = pgTable(
  'line_operators',
  {
    line_id: text('line_id')
      .references(() => linesTable.id)
      .notNull(),
    operator_id: text('operator_id')
      .references(() => operatorsTable.id)
      .notNull(),
    started_at: date('started_at', { mode: 'string' }),
    ended_at: date('ended_at', { mode: 'string' }),
    hash: text('hash').notNull(),
  },
  (table) => {
    return [
      primaryKey({ columns: [table.line_id, table.operator_id] }),
      index('line_operators_line_id_idx').on(table.line_id),
      index('line_operators_operator_id_idx').on(table.operator_id),
    ];
  },
);

// Entity Type: services
export const servicesTable = pgTable(
  'services',
  {
    id: text('id').primaryKey(),
    line_id: text('line_id')
      .references(() => linesTable.id)
      .notNull(),
    ...serviceEntitySharedColumns,
    ...timestampColumns,
  },
  (table) => {
    return [
      index('services_line_id_idx').on(table.line_id),
      foreignKey({
        columns: [table.line_id, table.group_id],
        foreignColumns: [
          lineServiceGroupsTable.line_id,
          lineServiceGroupsTable.id,
        ],
      }),
    ];
  },
);

// Normalized Entity Field: Line.services / Service.lineId
export const lineServicesTable = pgTable(
  'line_services',
  {
    line_id: text('line_id')
      .references(() => linesTable.id)
      .notNull(),
    service_id: text('service_id')
      .references(() => servicesTable.id)
      .notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.line_id, table.service_id] }),
      index('line_services_line_id_idx').on(table.line_id),
      index('line_services_service_id_idx').on(table.service_id),
    ];
  },
);

// Entity Type: ServiceRevision
export const serviceRevisionsTable = pgTable(
  'service_revisions',
  {
    id: text('id').notNull(),
    service_id: text('service_id')
      .references(() => servicesTable.id)
      .notNull(),
    start_at: date('start_at', { mode: 'string' }),
    end_at: date('end_at', { mode: 'string' }),
    operating_hours: jsonb('operating_hours').$type<OperatingHours>().notNull(),
    estimated_frequency: jsonb('estimated_frequency').$type<
      Service['revisions'][number]['estimatedFrequency']
    >(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.id, table.service_id] }),
      index('service_revisions_service_id_idx').on(table.service_id),
    ];
  },
);

// Normalized Entity Field: ServiceRevision.path.stations
export const serviceRevisionPathStationEntriesTable = pgTable(
  'service_revision_path_station_entries',
  {
    service_revision_id: text('service_revision_id').notNull(),
    service_id: text('service_id').notNull(),
    station_id: text('station_id').notNull(),
    display_code: text('display_code').notNull(),
    path_index: integer('path_index').notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      foreignKey({
        name: 'sr_path_entries_revision_fk',
        columns: [table.service_revision_id, table.service_id],
        foreignColumns: [
          serviceRevisionsTable.id,
          serviceRevisionsTable.service_id,
        ],
      }),
      foreignKey({
        name: 'sr_path_entries_station_fk',
        columns: [table.station_id],
        foreignColumns: [stationsTable.id],
      }),
      primaryKey({
        name: 'sr_path_entries_pk',
        columns: [
          table.service_revision_id,
          table.service_id,
          table.station_id,
          table.path_index,
        ],
      }),
      index('service_revision_path_entries_service_revision_id_idx').on(
        table.service_revision_id,
      ),
      index('service_revision_path_entries_service_id_idx').on(
        table.service_id,
      ),
      index('service_revision_path_entries_station_id_idx').on(
        table.station_id,
      ),
      index('service_revision_path_entries_path_index_idx').using(
        'btree',
        table.path_index.asc(),
      ),
    ];
  },
);

export const stationStructureTypeEnum = pgEnum(
  'station_structure_type',
  enumToPgEnum(StationStructureTypeSchema.enum),
);

// Normalized Entity Field: Station.stationCodes
export const stationCodesTable = pgTable(
  'station_codes',
  {
    line_id: text('line_id')
      .references(() => linesTable.id)
      .notNull(),
    station_id: text('station_id')
      .references(() => stationsTable.id)
      .notNull(),
    code: text('code').notNull(),
    started_at: date('started_at', { mode: 'string' }).notNull(),
    ended_at: date('ended_at', { mode: 'string' }),
    structure_type: stationStructureTypeEnum().notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.line_id, table.station_id, table.code] }),
      index('station_codes_line_id_idx').on(table.line_id),
      index('station_codes_station_id_idx').on(table.station_id),
    ];
  },
);

export const stationPlatformBoardingStatusEnum = pgEnum(
  'station_platform_boarding_status',
  enumToPgEnum(StationLayoutPlatformBoardingStatusSchema.enum),
);

// Normalized Entity Field: Station.layout.platforms
export const stationPlatformsTable = pgTable(
  'station_platforms',
  {
    station_id: text('station_id')
      .references(() => stationsTable.id, { onDelete: 'cascade' })
      .notNull(),
    platform_id: text('platform_id').notNull(),
    label: text('label').notNull(),
    last_updated: date('last_updated', { mode: 'string' }).notNull(),
    line_id: text('line_id')
      .references(() => linesTable.id)
      .notNull(),
    boarding_status: stationPlatformBoardingStatusEnum(),
    inference: jsonb('inference').$type<StationPlatform['inference']>(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.station_id, table.platform_id] }),
      index('station_platforms_line_id_idx').on(table.line_id),
    ];
  },
);

// Normalized Entity Field: Station.layout.exits
export const stationExitsTable = pgTable(
  'station_exits',
  {
    station_id: text('station_id')
      .references(() => stationsTable.id, { onDelete: 'cascade' })
      .notNull(),
    source_id: text('source_id').$type<StationLayoutExitSourceId>().notNull(),
    source_object_id: integer('source_object_id').notNull(),
    source_checksum: text('source_checksum').notNull(),
    label: text('label').notNull(),
    last_updated: date('last_updated', { mode: 'string' }).notNull(),
    geo: geometry('geo', { type: 'point', srid: 4326 }).notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({
        columns: [table.station_id, table.source_id, table.source_object_id],
      }),
      index('station_exits_geo_idx').using('gist', table.geo),
    ];
  },
);

// Normalized Entity Field: Station.layout.platforms[].serviceIds
export const stationPlatformServicesTable = pgTable(
  'station_platform_services',
  {
    station_id: text('station_id').notNull(),
    platform_id: text('platform_id').notNull(),
    service_id: text('service_id')
      .references(() => servicesTable.id, { onDelete: 'cascade' })
      .notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      foreignKey({
        name: 'station_platform_services_platform_fk',
        columns: [table.station_id, table.platform_id],
        foreignColumns: [
          stationPlatformsTable.station_id,
          stationPlatformsTable.platform_id,
        ],
      }).onDelete('cascade'),
      primaryKey({
        columns: [table.station_id, table.platform_id, table.service_id],
      }),
      index('station_platform_services_service_id_idx').on(table.service_id),
    ];
  },
);

// Normalized Entity Field: Station.landmarkIds
export const stationLandmarksTable = pgTable(
  'station_landmarks',
  {
    station_id: text('station_id')
      .references(() => stationsTable.id)
      .notNull(),
    landmark_id: text('landmark_id')
      .references(() => landmarksTable.id)
      .notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.station_id, table.landmark_id] }),
      index('station_landmarks_station_id_idx').on(table.station_id),
      index('station_landmarks_landmark_id_idx').on(table.landmark_id),
    ];
  },
);

export const issueTypeEnum = pgEnum(
  'issue_type',
  enumToPgEnum(IssueTypeSchema.enum),
);

/**
 * Shared by `issues` and `issues_next`.
 * Evidences and impact events are JSON on `issues_next` only; live normalizes to child tables.
 */
export const issueEntitySharedColumns = {
  type: issueTypeEnum().notNull(),
  title: jsonb('title').$type<Translations>().notNull(),
  title_meta: jsonb('title_meta').$type<TranslationsMeta>().notNull(),
  hash: text('hash').notNull(),
};

export const issuesNextTable = pgTable('issues_next', {
  id: text('id').primaryKey(),
  ...issueEntitySharedColumns,
  ...issuesStagingExtraColumns,
});

// Entity Type: Issue
export const issuesTable = pgTable('issues', {
  id: text('id').primaryKey(),
  ...issueEntitySharedColumns,
  ...timestampColumns,
});

export const evidenceTypeEnum = pgEnum(
  'evidence_type',
  enumToPgEnum(EvidenceTypeSchema.enum),
);

// EntityType: Evidence
export const evidencesTable = pgTable(
  'evidences',
  {
    id: text('id').primaryKey(),
    ts: timestamp('ts', { withTimezone: true, mode: 'string' }).notNull(),
    text: text('text').notNull(),
    type: evidenceTypeEnum().notNull(),
    render: jsonb('render').$type<EvidenceRender>(),
    source_url: text('source_url').notNull(),
    issue_id: text('issue_id')
      .references(() => issuesTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      index('evidences_issue_id_idx').on(table.issue_id),
      index('evidences_ts_idx').using('btree', table.ts.desc()),
    ];
  },
);

// Entity Type: ImpactEvent
export const impactEventsTable = pgTable(
  'impact_events',
  {
    id: text('id').primaryKey(),
    ts: timestamp('ts', { withTimezone: true, mode: 'string' }).notNull(),
    issue_id: text('issue_id')
      .references(() => issuesTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    type: text('type').$type<ImpactEvent['type']>().notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [index('impact_events_issue_id_idx').on(table.issue_id)];
  },
);

// Normalized Entity Field: ImpactEvent.basis.evidenceId
export const impactEventBasisEvidencesTable = pgTable(
  'impact_event_basis_evidences',
  {
    impact_event_id: text('impact_event_id')
      .references(() => impactEventsTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    evidence_id: text('evidence_id')
      .references(() => evidencesTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.impact_event_id, table.evidence_id] }),
      index('impact_event_basis_evidences_impact_event_id_idx').on(
        table.impact_event_id,
      ),
      index('impact_event_basis_evidences_evidence_id_idx').on(
        table.evidence_id,
      ),
    ];
  },
);

// Canonical periods as emitted by `periods.set` events. Operational resolution is
// derived at read time or during analytics fact generation.
export const impactEventPeriodsTable = pgTable(
  'impact_event_periods',
  {
    impact_event_id: text('impact_event_id')
      .references(() => impactEventsTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    index: integer('index').notNull(),
    start_at: timestamp('start_ts', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    end_at: timestamp('end_ts', { withTimezone: true, mode: 'string' }),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.impact_event_id, table.index] }),
      index('impact_event_periods_start_at_idx').using(
        'btree',
        table.start_at.asc(),
      ),
      index('impact_event_periods_end_at_idx').using(
        'btree',
        table.end_at.asc(),
      ),
    ];
  },
);

// Derived daily issue facts. These are rebuildable analytics outputs rather than
// canonical source data, and may depend on `resolvePeriods(... kind: operational)`.
export const issueDayFactsTable = pgTable(
  'issue_day_facts',
  {
    date: date('date', { mode: 'string' }).notNull(),
    issue_id: text('issue_id')
      .references(() => issuesTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    issue_type: issueTypeEnum().notNull(),
    as_of: timestamp('as_of', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    active_anytime: boolean('active_anytime').notNull(),
    active_end_of_day: boolean('active_end_of_day').notNull(),
    duration_seconds: integer('duration_seconds').notNull(),
    inferred_interval_count: integer('inferred_interval_count').notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.date, table.issue_id] }),
      index('issue_day_facts_issue_id_idx').on(table.issue_id),
      index('issue_day_facts_date_issue_type_idx').on(
        table.date,
        table.issue_type,
      ),
      index('issue_day_facts_as_of_idx').using('btree', table.as_of.asc()),
    ];
  },
);

// Rebuildable issue-to-station projection. Public station summaries use this
// instead of reconstructing every issue branch from impact-event history.
export const stationIssueFactsTable = pgTable(
  'station_issue_facts',
  {
    station_id: text('station_id')
      .references(() => stationsTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    issue_id: text('issue_id')
      .references(() => issuesTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    issue_type: issueTypeEnum().notNull(),
    latest_activity_at: timestamp('latest_activity_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    as_of: timestamp('as_of', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.station_id, table.issue_id] }),
      index('station_issue_facts_issue_id_idx').on(table.issue_id),
      index('station_issue_facts_station_type_activity_idx').on(
        table.station_id,
        table.issue_type,
        table.latest_activity_at,
      ),
      index('station_issue_facts_as_of_idx').using('btree', table.as_of.asc()),
    ];
  },
);

// Derived daily uptime and incident facts per line. This is the intended landing
// zone for analytical queries that would otherwise need to recompute operational
// periods across the full issue history on every request.
export const lineDayFactsTable = pgTable(
  'line_day_facts',
  {
    date: date('date', { mode: 'string' }).notNull(),
    line_id: text('line_id')
      .references(() => linesTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    as_of: timestamp('as_of', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    service_seconds: integer('service_seconds').notNull(),
    downtime_disruption_seconds: integer(
      'downtime_disruption_seconds',
    ).notNull(),
    downtime_maintenance_seconds: integer(
      'downtime_maintenance_seconds',
    ).notNull(),
    downtime_infra_seconds: integer('downtime_infra_seconds').notNull(),
    issue_count_disruption: integer('issue_count_disruption').notNull(),
    issue_count_maintenance: integer('issue_count_maintenance').notNull(),
    issue_count_infra: integer('issue_count_infra').notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.date, table.line_id] }),
      index('line_day_facts_line_id_idx').on(table.line_id),
      index('line_day_facts_date_idx').on(table.date),
      index('line_day_facts_as_of_idx').using('btree', table.as_of.asc()),
    ];
  },
);

// Rebuildable issue intervals clipped to a line's service window for a given
// day. These retain the timeline shape behind line_day_facts aggregates so UI
// reads can represent overlapping issue types without treating them as a stack.
export const lineDayIssueIntervalsTable = pgTable(
  'line_day_issue_intervals',
  {
    date: date('date', { mode: 'string' }).notNull(),
    line_id: text('line_id').notNull(),
    issue_id: text('issue_id')
      .references(() => issuesTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    interval_index: integer('interval_index').notNull(),
    issue_type: issueTypeEnum().notNull(),
    start_at: timestamp('start_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    end_at: timestamp('end_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    as_of: timestamp('as_of', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({
        columns: [
          table.date,
          table.line_id,
          table.issue_id,
          table.interval_index,
        ],
      }),
      foreignKey({
        name: 'line_day_issue_intervals_line_day_fact_fk',
        columns: [table.date, table.line_id],
        foreignColumns: [lineDayFactsTable.date, lineDayFactsTable.line_id],
      })
        .onDelete('cascade')
        .onUpdate('cascade'),
      index('line_day_issue_intervals_line_id_date_idx').on(
        table.line_id,
        table.date,
      ),
      index('line_day_issue_intervals_issue_id_idx').on(table.issue_id),
      index('line_day_issue_intervals_date_issue_type_idx').on(
        table.date,
        table.issue_type,
      ),
      index('line_day_issue_intervals_as_of_idx').using(
        'btree',
        table.as_of.asc(),
      ),
    ];
  },
);

// Precomputed public statistics payload. This keeps chart assembly off the SSR
// request path while preserving a rebuildable fallback.
export const statisticsSnapshotsTable = pgTable(
  'statistics_snapshots',
  {
    id: text('id').primaryKey(),
    as_of: timestamp('as_of', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    data: jsonb('data').$type<unknown>().notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      index('statistics_snapshots_as_of_idx').using(
        'btree',
        table.as_of.desc(),
      ),
    ];
  },
);

// Precomputed sitemap entity and history bounds. Public sitemap requests read
// this compact projection instead of constructing the complete dataset.
export const sitemapSnapshotsTable = pgTable(
  'sitemap_snapshots',
  {
    id: text('id').primaryKey(),
    as_of: timestamp('as_of', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    data: jsonb('data').$type<unknown>().notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      index('sitemap_snapshots_as_of_idx').using('btree', table.as_of.desc()),
    ];
  },
);

export const impactEventServiceScopeTypeEnum = pgEnum(
  'impact_event_service_scope_type',
  enumToPgEnum(ServiceScopeTypeSchema.enum),
);

// Normalized Entity Field: ImpactEventServiceScopeSet.serviceScopes
export const impactEventServiceScopesTable = pgTable(
  'impact_event_service_scopes',
  {
    impact_event_id: text('impact_event_id')
      .references(() => impactEventsTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    index: integer('index').notNull(),
    type: impactEventServiceScopeTypeEnum().notNull(),
    // NOTE: These fields are nullable because they are dependent on the `type` field.
    station_id: text('station_id').references(() => stationsTable.id),
    from_station_id: text('from_station_id').references(() => stationsTable.id),
    to_station_id: text('to_station_id').references(() => stationsTable.id),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.impact_event_id, table.index] }),
      index('impact_event_service_scopes_impact_event_id_idx').on(
        table.impact_event_id,
      ),
      index('impact_event_service_scopes_type_idx').on(table.type),
      index('impact_event_service_scopes_station_id_idx').on(table.station_id),
      index('impact_event_service_scopes_from_station_id_idx').on(
        table.from_station_id,
      ),
      index('impact_event_service_scopes_to_station_id_idx').on(
        table.to_station_id,
      ),
      check(
        'impact_event_service_scopes_type_station_shape_check',
        sql`
          (
            ${table.type} = 'service.whole'
            and ${table.station_id} is null
            and ${table.from_station_id} is null
            and ${table.to_station_id} is null
          )
          or (
            ${table.type} = 'service.point'
            and ${table.station_id} is not null
            and ${table.from_station_id} is null
            and ${table.to_station_id} is null
          )
          or (
            ${table.type} = 'service.segment'
            and ${table.station_id} is null
            and ${table.from_station_id} is not null
            and ${table.to_station_id} is not null
          )
        `,
      ),
    ];
  },
);

export const serviceEffectKindEnum = pgEnum(
  'service_effect_kind',
  enumToPgEnum(ServiceEffectKindSchema.enum),
);

// Normalized Entity Field: ImpactEventServiceEffectSet.effect (ServiceEffect)
export const impactEventServiceEffectsTable = pgTable(
  'impact_event_service_effects',
  {
    impact_event_id: text('impact_event_id')
      .references(() => impactEventsTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    kind: serviceEffectKindEnum().notNull(),
    // Present only when kind=delay
    duration: interval('duration'),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.impact_event_id, table.kind] }),
      index('impact_event_service_effects_impact_event_id_idx').on(
        table.impact_event_id,
      ),
      index('impact_event_service_effects_kind_idx').on(table.kind),
    ];
  },
);

export const facilityEffectKindEnum = pgEnum(
  'facility_effect_kind',
  enumToPgEnum(FacilityEffectKindSchema.enum),
);

// Normalized Entity Field: ImpactEventFacilityEffectSet.effect (FacilityEffect)
export const impactEventFacilityEffectsTable = pgTable(
  'impact_event_facility_effects',
  {
    impact_event_id: text('impact_event_id')
      .references(() => impactEventsTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    kind: facilityEffectKindEnum().notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.impact_event_id, table.kind] }),
      index('impact_event_facility_effects_impact_event_id_idx').on(
        table.impact_event_id,
      ),
      index('impact_event_facility_effects_kind_idx').on(table.kind),
    ];
  },
);

// Normalized Entity Field: ImpactEvent.entity (AffectedEntityService)
export const impactEventEntityServicesTable = pgTable(
  'impact_event_entity_services',
  {
    impact_event_id: text('impact_event_id')
      .references(() => impactEventsTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    service_id: text('service_id')
      .references(() => servicesTable.id)
      .notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.impact_event_id, table.service_id] }),
      index('impact_event_entity_services_impact_event_id_idx').on(
        table.impact_event_id,
      ),
      index('impact_event_entity_services_service_id_idx').on(table.service_id),
    ];
  },
);

export const affectedEntityFacilityKindEnum = pgEnum(
  'affected_entity_facility_kind',
  enumToPgEnum(AffectedEntityFacilityKindSchema.enum),
);

// Normalized Entity Field: ImpactEvent.entity (AffectedEntityFacility)
export const impactEventEntityFacilitiesTable = pgTable(
  'impact_event_entity_facilities',
  {
    impact_event_id: text('impact_event_id')
      .references(() => impactEventsTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    station_id: text('station_id')
      .references(() => stationsTable.id)
      .notNull(),
    line_id: text('line_id').references(() => linesTable.id),
    kind: affectedEntityFacilityKindEnum().notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({
        columns: [table.impact_event_id, table.station_id, table.kind],
      }),
      index('impact_event_entity_facilities_impact_event_id_idx').on(
        table.impact_event_id,
      ),
      index('impact_event_entity_facilities_station_id_idx').on(
        table.station_id,
      ),
      index('impact_event_entity_facilities_line_id_idx').on(table.line_id),
    ];
  },
);

export const impactEventCauseTypeEnum = pgEnum(
  'impact_event_cause_type',
  enumToPgEnum({
    ...CauseDisruptionSchema.enum,
    ...CauseMaintenanceSchema.enum,
    ...CauseInfraSchema.enum,
  }),
);

export const impactEventCausesTable = pgTable(
  'impact_event_causes',
  {
    impact_event_id: text('impact_event_id')
      .references(() => impactEventsTable.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      })
      .notNull(),
    type: impactEventCauseTypeEnum().notNull(),
    ...timestampColumns,
  },
  (table) => {
    return [
      primaryKey({ columns: [table.impact_event_id, table.type] }),
      index('impact_event_causes_impact_event_id_idx').on(
        table.impact_event_id,
      ),
    ];
  },
);
