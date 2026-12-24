-- user-service: the number a closed account's delete request holds (D-119).
--   privacy_requests.phone_e164  messaging-gateway keeps messages by number, so it asks for the
--                                number to erase (`getErasureTarget`); user-service nulls it once
--                                messaging-gateway has answered. It cannot stay on users.users: the
--                                number is unique there, and its next owner must be able to register.
-- Only an open delete request may hold one, so no request can be completed with its number still
-- there. Not unique: two closed accounts may have had the same number in turn.
-- Additive (nullable; no request stored before this holds a number). The policies and rights are
-- unchanged: a customer writes and reads their own request, only `system` changes one, staff read
-- none.
set local role svc_user_owner;

alter table users.privacy_requests
  add column phone_e164 text,
  add constraint privacy_requests_phone check (phone_e164 is null
    or (phone_e164 ~ '^\+[1-9][0-9]{6,14}$' and kind = 'delete' and status = 'open'));

reset role;
