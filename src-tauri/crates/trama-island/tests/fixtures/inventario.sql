create table stock (producto text primary key, nombre text not null, bodega text not null, stock integer not null);
insert into stock values
  ('P-1', 'Tornillo', 'Central', 2),
  ('P-2', 'Tuerca', 'Central', 10),
  ('P-3', 'Arandela', 'Central', 5),
  ('P-4', 'Perno', 'Norte', 1);
