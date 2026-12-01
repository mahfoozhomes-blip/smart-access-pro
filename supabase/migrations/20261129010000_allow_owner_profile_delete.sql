-- Users -> "Delete user" removes the app-level profile row after revoking the
-- person's share keys, tenancy and credentials. Authentication identities are
-- never touched from the browser.
--
-- The policy is owner-only and refuses self-deletion, so an owner cannot remove
-- their own last administrative account by accident.

do $$
begin
  if to_regclass('public.profiles') is null then
    raise notice 'public.profiles does not exist; skipping owner delete policy';
    return;
  end if;

  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'profiles'
      and policyname = 'profiles_owner_delete_other'
  ) then
    execute $policy$
      create policy "profiles_owner_delete_other"
        on public.profiles
        for delete
        to authenticated
        using (
          id <> auth.uid()
          and exists (
            select 1
            from public.profiles caller
            where caller.id = auth.uid()
              and caller.role = 'owner'
              and caller.status = 'active'
          )
        )
    $policy$;
  end if;
end
$$;
