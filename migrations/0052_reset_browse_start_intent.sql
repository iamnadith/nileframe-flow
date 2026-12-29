DO $$
DECLARE definition text;
BEGIN
  SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) INTO definition;
  definition:=replace(definition,'SET last_activity=0,active_until=0',
    'SET last_activity=0,active_until=0,manual_start_pending=0');
  EXECUTE definition;
END $$;
