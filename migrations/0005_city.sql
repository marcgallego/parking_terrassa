-- Pàrquings públics de Terrassa segons el servei de l'Ajuntament.
--
-- L'Ajuntament publica l'estat dels pàrquings públics de la ciutat a
-- https://emap.terrassa.cat/transitTerrassa/parquings.asmx (el mateix servei que
-- alimenta els rètols de la via pública). Hi surten els tres pàrquings Saba que
-- ja es capturaven de saba.es, amb les mateixes xifres, i uns quants més. És la
-- font principal: la de saba.es queda com a contrast i com a historial dels dies
-- d'abans.

-- Fitxa de cada pàrquing que el servei llista, tant si publica dades com si no.
-- Es manté al dia des de la mateixa captura: el `code` és el codi del servei
-- (CODI_PQ) i no canvia; el nom i les coordenades, si l'Ajuntament els canvia,
-- s'actualitzen. L'slug es fixa la primera vegada i ja no es toca, perquè és el
-- que surt als CSV.
CREATE TABLE IF NOT EXISTS city_parkings (
  code       INTEGER PRIMARY KEY,   -- codi del servei municipal (CODI_PQ)
  slug       TEXT    NOT NULL UNIQUE,
  name       TEXT    NOT NULL,      -- nom publicat, sense l'asterisc del principi
  lat        REAL    NOT NULL,
  lon        REAL    NOT NULL,
  first_seen INTEGER NOT NULL       -- segons Unix (UTC) de la primera captura que el va veure
) WITHOUT ROWID;

-- Una fila per cada lectura publicada. El servei actualitza cada pàrquing cada
-- cinc minuts, aproximadament, i porta l'hora de la mesura: aquesta és la clau,
-- no l'hora de la captura. Com que es consulta cada minut, la mateixa lectura es
-- veu unes quantes vegades; INSERT OR IGNORE només en desa la primera.
CREATE TABLE IF NOT EXISTS city_readings (
  ts         INTEGER NOT NULL,   -- instant de la mesura que publica el servei, segons Unix (UTC)
  code       INTEGER NOT NULL,
  capacity   INTEGER NOT NULL,
  available  INTEGER NOT NULL,
  status     TEXT    NOT NULL,   -- estat publicat (per exemple, LIBRE)
  seen_ts    INTEGER NOT NULL,   -- minut de la captura que la va veure per primer cop
  local_date TEXT    NOT NULL,   -- AAAA-MM-DD en hora local (Europe/Madrid)
  local_hour INTEGER NOT NULL,
  local_dow  INTEGER NOT NULL,   -- 0 = dilluns ... 6 = diumenge
  PRIMARY KEY (ts, code)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_city_readings_local_date ON city_readings (local_date, code);

-- Agregat horari, per als gràfics de setmanes i mesos.
CREATE TABLE IF NOT EXISTS city_hourly (
  hour_ts       INTEGER NOT NULL,
  code          INTEGER NOT NULL,
  local_date    TEXT    NOT NULL,
  local_hour    INTEGER NOT NULL,
  local_dow     INTEGER NOT NULL,
  n             INTEGER NOT NULL,
  capacity      INTEGER NOT NULL,
  avg_available REAL    NOT NULL,
  min_available INTEGER NOT NULL,
  max_available INTEGER NOT NULL,
  PRIMARY KEY (hour_ts, code)
) WITHOUT ROWID;
