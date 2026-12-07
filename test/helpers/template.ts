/** The database every test database is cloned from. Built once per run by test/global-setup.ts. */
export const TEMPLATE_DB = 'ratecon_template';

export const withDatabase = (url: string, database: string): string => {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
};
