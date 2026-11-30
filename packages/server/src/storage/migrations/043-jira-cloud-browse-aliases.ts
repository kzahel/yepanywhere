const isCloudAlias = `site GLOB 'https://?*.atlassian.net/jira'
 AND SUBSTR(site, LENGTH('https://')+1, LENGTH(site)-LENGTH('https://.atlassian.net/jira'))
     NOT GLOB '*[^a-z0-9-]*'`;

export const JIRA_CLOUD_BROWSE_ALIASES = `
INSERT INTO jira_project_sites(prefix,site,project_id,learned_at)
 SELECT prefix,SUBSTR(site,1,LENGTH(site)-LENGTH('/jira')),project_id,learned_at
 FROM jira_project_sites WHERE ${isCloudAlias}
 ON CONFLICT(prefix,site,project_id) DO UPDATE SET
 learned_at=MIN(jira_project_sites.learned_at,excluded.learned_at);
DELETE FROM jira_project_sites WHERE ${isCloudAlias};
INSERT INTO issue_registry_work(id,phase,after_id) SELECT 1,1,0 WHERE changes()>0
 ON CONFLICT(id) DO UPDATE SET after_id=0 WHERE phase=1;
`;
