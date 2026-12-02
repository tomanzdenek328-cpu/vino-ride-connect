CREATE OR REPLACE FUNCTION public.helper_list_drivers()
RETURNS TABLE(id uuid, call_sign text, full_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.is_helper_dispatcher(auth.uid()) THEN RAISE EXCEPTION 'Forbidden'; END IF;
  RETURN QUERY
    SELECT p.id, p.call_sign, p.full_name
    FROM public.profiles p
    WHERE EXISTS (SELECT 1 FROM public.user_roles r WHERE r.user_id = p.id AND r.role = 'driver')
    ORDER BY p.call_sign;
END $$;

CREATE OR REPLACE FUNCTION public.helper_assign_order(_order_id uuid, _driver_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer;
BEGIN
  IF NOT public.is_helper_dispatcher(auth.uid()) THEN RAISE EXCEPTION 'Forbidden'; END IF;
  IF NOT public.has_role(_driver_id, 'driver') THEN RAISE EXCEPTION 'Not a driver'; END IF;
  UPDATE public.orders
     SET assigned_driver_id = _driver_id, assigned_driver_ids = ARRAY[_driver_id], status = 'assigned'
   WHERE id = _order_id AND status = 'pending' AND assigned_driver_id IS NULL
     AND cardinality(assigned_driver_ids) = 0
     AND approval = 'approved'
     AND partner_direction IS DISTINCT FROM 'out';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END $$;

CREATE OR REPLACE FUNCTION public.helper_release_order(_order_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer;
BEGIN
  IF NOT public.is_helper_dispatcher(auth.uid()) THEN RAISE EXCEPTION 'Forbidden'; END IF;
  UPDATE public.orders
     SET released = true
   WHERE id = _order_id AND released = false
     AND status IN ('pending','assigned','accepted')
     AND partner_direction IS DISTINCT FROM 'out'
     AND (assigned_driver_id = auth.uid() OR auth.uid() = ANY(assigned_driver_ids)
          OR (status = 'pending' AND assigned_driver_id IS NULL AND cardinality(assigned_driver_ids) = 0));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END $$;

REVOKE EXECUTE ON FUNCTION public.helper_list_drivers() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.helper_assign_order(uuid, uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.helper_release_order(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.helper_list_drivers() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.helper_assign_order(uuid, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.helper_release_order(uuid) TO authenticated, service_role;