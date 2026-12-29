-- Session revocation timestamp and TOTP replay protection columns on admin_users.
alter table admin_users add column sessions_valid_after integer not null default 0;
alter table admin_users add column totp_last_step integer;
