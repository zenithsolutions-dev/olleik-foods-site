drop function if exists analytics_product_sales(timestamptz, timestamptz);
create function analytics_product_sales(p_start timestamptz, p_end timestamptz)
returns table (
  product_id uuid, name text, sku text, units bigint, revenue_cents bigint,
  cost_cents bigint, costed_lines bigint, total_lines bigint, costed_revenue_cents bigint
)
language sql security definer set search_path = public stable
as $$
  select oi.product_id, max(oi.name), max(oi.sku), sum(oi.qty)::bigint, sum(oi.line_total_cents)::bigint,
         sum(oi.qty * oic.cost_cents)::bigint, count(oic.cost_cents)::bigint, count(*)::bigint,
         sum(oi.line_total_cents) filter (where oic.cost_cents is not null)::bigint
  from order_items oi
  join orders o on o.id = oi.order_id
  left join order_item_costs oic on oic.order_id = oi.order_id and oic.product_id = oi.product_id
  where o.status in ('confirmed','prepared','completed')
    and (p_start is null or o.created_at >= p_start)
    and (p_end is null or o.created_at < p_end)
  group by oi.product_id
$$;
revoke all on function analytics_product_sales(timestamptz, timestamptz) from public, authenticated, anon;
grant execute on function analytics_product_sales(timestamptz, timestamptz) to service_role;
