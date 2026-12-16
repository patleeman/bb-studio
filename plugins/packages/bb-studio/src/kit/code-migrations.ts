// Historical Code schema, sourced from src/migrations.ts.
// Append schema changes only at the END of MIGRATIONS in src/migrations.ts.
import { MIGRATIONS as STUDIO_MIGRATIONS } from "../migrations";

export const COMMENT_MIGRATIONS = STUDIO_MIGRATIONS.slice(70, 72);

export const MIGRATIONS = [...STUDIO_MIGRATIONS.slice(65, 72), STUDIO_MIGRATIONS[91]!];
