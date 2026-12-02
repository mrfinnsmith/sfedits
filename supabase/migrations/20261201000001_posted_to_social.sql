-- sfedits#47: mark whether an edit went out on social.
--
-- Until now every row was an edit the bot posted to Bluesky and Mastodon. The
-- backfill in scripts/backfill-unposted.js adds watched edits the bot never
-- posted, screened for PII the same way the bot screens a post. Those rows
-- carry posted_to_social = false.
--
--   posted_to_social  NEW, boolean, not null, default true. The bot's live
--                     recordEdit never sends it, so every live post stays
--                     true. Only the backfill sends false. An edit that went
--                     out on Bluesky but failed on Mastodon counts as posted.
--
-- The table's rule changes from "posted edits only" to "edits safe to show":
-- an edit PII screening refused to publish is still never written here.
--
-- posted_at keeps its name. For rows with posted_to_social = false it holds the
-- Wikipedia edit time, because nothing was posted.
--
-- New columns are not readable by anon until they are named in the column
-- grant (see 20261019000002), so this grants SELECT on the new column. The site
-- selects it, so this migration must run before the site change ships.
--
-- Run as postgres (Supabase SQL editor). Safe to run twice.


alter table public.wikipedia_edits
  add column if not exists posted_to_social boolean not null default true;

comment on table public.wikipedia_edits is
  'sfedits#7, #22, #47: Wikipedia edits to watched articles that are safe to show. posted_to_social says whether the SF Edits bot posted the edit to Bluesky or Mastodon. An edit withheld by the bot PII screening must never be written here. The editor IP is stored in ip when Wikipedia gives one, but the public (anon) key cannot read that column. See docs/data-dictionary.md.';

comment on column public.wikipedia_edits.posted_to_social is
  'True when the bot posted the edit to social (Bluesky, Mastodon or both). False for edits added by the backfill (sfedits#47) that the bot never posted; they passed the same PII screening a post does. The live bot never sends this column, so its rows take the default, true.';

comment on column public.wikipedia_edits.posted_at is
  'When posted_to_social is true: when the bot posted the edit, supplied by the bot (for backfilled Bluesky-only posts, the Bluesky post time). When false: the Wikipedia edit time, since nothing was posted. created_at is when the row landed.';

grant select (posted_to_social) on public.wikipedia_edits to anon, authenticated;

notify pgrst, 'reload schema';


-- ---------------------------------------------------------------------------
-- Verify after running (SQL editor):
--
--   -- Expect: boolean, NO, true.
--   select data_type, is_nullable, column_default
--     from information_schema.columns
--    where table_schema = 'public' and table_name = 'wikipedia_edits'
--      and column_name = 'posted_to_social';
--
--   -- Every existing row was posted; expect 0.
--   select count(*) from public.wikipedia_edits where not posted_to_social;
--
--   -- Expect true, false.
--   select has_column_privilege('anon', 'public.wikipedia_edits', 'posted_to_social', 'select') as anon_posted,
--          has_column_privilege('anon', 'public.wikipedia_edits', 'ip', 'select')               as anon_ip;
-- ---------------------------------------------------------------------------
