-- A customer's session reads its own rows (0001, 0009) but not the shop's notes in them. A column can only be kept
-- back by granting the others one by one: "revoke select (notes)" does nothing while the whole table is granted.
-- Any column added later must be granted here too before the portal can read it.
revoke select on customers, orders from anon, authenticated;
grant select (id, user_id, business_name, contact_name, email, phone, address, status, payment_terms, visibility_mode, created_at)
  on customers to authenticated;
grant select (id, customer_id, status, fulfillment, notes, payment_terms_snapshot, total_cents, client_token, created_at, confirmed_at, completed_at, cancelled_at)
  on orders to authenticated;
