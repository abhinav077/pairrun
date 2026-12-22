-- The same data every time: 40 regions, 200 trails with 10 stops each, and one demo user. The app
-- has made the tables by then (Flyway, when it starts).
begin;
truncate stops, trails, regions, users restart identity;

-- The demo login the flows use (login.setup.ts): trails-demo-password. It opens only this
-- example's own data.
insert into users (id, email, password)
values (1, 'demo@example.com', '$2a$10$xPFjRBZ8xxjCUsxB3a.aW.6KT9lRlRrNWLx/tu/GU/8w0IKAPKgiS');
insert into regions (id, name) select n, 'Region ' || n from generate_series(1, 40) n;
insert into trails (id, name, region_id, user_id)
select n, 'Trail ' || n, n % 40 + 1, case when n <= 5 then 1 end from generate_series(1, 200) n;
insert into stops (trail_id, name)
select trail, 'Stop ' || n || ' of trail ' || trail
from generate_series(1, 200) trail, generate_series(1, 10) n;
commit;
