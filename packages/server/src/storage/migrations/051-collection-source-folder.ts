/** The folder a listed source was read from, beside the project it is filed under. Frozen SQL. */
export const COLLECTION_SOURCE_FOLDER_SCHEMA = `
ALTER TABLE collection_cache_sources ADD COLUMN folder_project_id TEXT;
UPDATE collection_checkpoint SET valid=0 WHERE id=1;
`;
