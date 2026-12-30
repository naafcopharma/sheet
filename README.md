# Sheet

A shared online sheet. Each column has its own dropdown options, and every cell
takes either an option from the list or anything you type. Changes show up live
for everyone who has the page open. Columns with "date" in their name open a calendar.

Every month has its own sheet, shown as tabs along the bottom. When a new month
begins, its sheet is created with the previous month's columns and empty cells.

- **Filtering, sorting and hiding columns** only change your own view.
- **Viewing:** anyone with the link.
- **Editing:** only people listed as editors, after signing in.

The page is hosted on GitHub Pages. The sheet's contents are stored in Supabase,
not in this repository.

## Setup

1. Create a project at [supabase.com](https://supabase.com).
2. In **SQL Editor**, paste all of [`setup.sql`](setup.sql) and press **Run**.
3. In **Authentication > Users**, add a user with an email and password.
4. Back in **SQL Editor**, make that user an editor:

   ```sql
   insert into public.sheet_editors
   select id from auth.users where email = 'name@example.com';
   ```

5. In **Settings > API Keys**, copy the project URL and the publishable key into
   [`config.js`](config.js). Both are safe to publish. Never put a secret key
   (`sb_secret_…`) in this repository.
6. In this repository, open **Settings > Pages**, choose **Deploy from a branch**,
   then `main` and `/ (root)`.

After updating to a newer version, run `setup.sql` again. It keeps all your data.

To let someone else edit, repeat steps 3 and 4 with their email. To take access
away:

```sql
delete from public.sheet_editors
where user_id = (select id from auth.users where email = 'name@example.com');
```

## Good to know

- Free Supabase projects pause after a week without use. Resume the project from
  the Supabase dashboard; nothing is lost.
- Deleted rows and columns are only hidden, so Undo can bring them back.
- `vendor/supabase.js` is [supabase-js](https://github.com/supabase/supabase-js)
  2.121.0 (MIT licence).
