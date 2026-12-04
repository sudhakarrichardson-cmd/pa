-- 027  Set Docker-hostname-based endpoint_url and descriptions for all registered apps.
-- Re-runnable: ON CONFLICT updates the URL and description so they stay correct after a server
-- migration (IP addresses change; container names are stable across deploys).

alter table pa.app_registry add column if not exists description text not null default '';

insert into pa.app_registry (app_id, app_name, app_type, categories, service_pincodes,
                              endpoint_url, secret_env, capabilities, mode, status, description)
values
  ('textiles-padmavathi', 'Padmavathi Textiles', 'ordering',
   '{cloth,textiles}', '{}',
   'http://textiles-api:8091/pa',
   'PA_APP_SECRET_TEXTILES',
   '{check_availability,place_order}',
   'mediated', 'active',
   'Orders cloth and textile products such as sarees, nighties, shirts and other garments from Padmavathi Textiles.'),

  ('vegibot', 'Kavya Vegetables', 'ordering',
   '{vegetables}', '{524201}',
   'http://vegistore-pa:8096/pa',
   'PA_APP_SECRET_VEGIBOT',
   '{check_availability,place_order}',
   'mediated', 'active',
   'Orders fresh vegetables and grocery items. Checks availability and price, then delivers to your address.'),

  ('scheduler', 'Scheduler', 'appointment',
   '{appointment}', '{524201}',
   'http://scheduler-pa:8097/pa',
   'PA_APP_SECRET_SCHEDULER',
   '{check_availability,book_slot,cancel_slot}',
   'booking', 'active',
   'Books appointments with local service providers such as dental clinics, doctors and hospitals. Lists available time slots and confirms bookings.'),

  ('helplawyer', 'HelpLawyer', 'legal',
   '{legal,lawyer}', '{}',
   'http://helplawyer-pa:8098/pa',
   'PA_APP_SECRET_HELPLAWYER',
   '{query}',
   'query', 'active',
   'Answers legal questions, provides case status updates and connects you with a lawyer for consultation.')

on conflict (app_id) do update
  set endpoint_url = excluded.endpoint_url,
      description  = excluded.description,
      status       = excluded.status,
      updated_at   = now();

-- Verify
select app_id, endpoint_url, status from pa.app_registry order by app_id;
