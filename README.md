# Ocupació dels pàrquings públics de Terrassa

Dataset obert amb l'ocupació dels pàrquings públics de Terrassa, amb dashboard i API. La captura, les dades i l'API corren a Cloudflare (Workers + D1) i la web es publica a Netlify, sense cap servidor propi.

**Dashboard i dades**: https://parking-terrassa.netlify.app

L'adreça del Worker, https://parking.terrassa.workers.dev, també respon, però durant els partits de LaLiga pot no carregar des d'Espanya: vegeu [Netlify i els bloquejos de LaLiga](#netlify-i-els-bloquejos-de-laliga).

## Fonts

**Font principal: el servei municipal.** L'Ajuntament de Terrassa publica l'estat dels pàrquings públics de la ciutat a [`emap.terrassa.cat/transitTerrassa/parquings.asmx`](https://emap.terrassa.cat/transitTerrassa/parquings.asmx), el mateix servei que alimenta els rètols de places lliures dels carrers. Se'n fa servir `list?parkings=`, un XML amb tots els pàrquings en una sola petició (n'hi ha altres formats: `geoRSS`, `kml`, `info?codiParquing=N`). Hi surten els tres pàrquings Saba, amb les mateixes places lliures que saba.es, i quatre més:

| codi | slug | Pàrquing | Places | id Saba |
|---|---|---|---|---|
| 1 | `sant-leopold` | Sant Leopold | 118 | |
| 2 | `av-barcelona` | Av. Barcelona | 126 | |
| 5 | `vapor-gran` | Vapor Gran | 272 | |
| 7 | `vapor-ventallo` | Vapor Ventalló | 246 | |
| 8 | `dr-robert` | Dr. Robert | 397 | 53 |
| 9 | `placa-vella` | Plaça Vella | 283 | 54 |
| 11 | `raval-de-montserrat` | Raval de Montserrat (Saba Ajuntament-Mercat) | 235 | 55 |

Places a 3 de desembre del 2026; es desen a cada lectura, perquè poden canviar. El servei en llista onze més (Pl. Progrés, Lluís Companys, Vapor Universitari, Segle XXI, Topete…) sense dades: o bé no en dona cap, o bé una mesura de fa mesos amb zero places. Surten a la fitxa (`/api/city/parkings`) i, si algun dia comencen a publicar, la captura els recollirà sense tocar res.

Cada pàrquing porta l'hora de la seva mesura i s'actualitza cada cinc minuts, aproximadament: l'hora avança encara que la xifra no canviï. Per això cada lectura es desa amb aquesta hora, no amb la de la captura, i la mateixa mesura vista diverses vegades (la captura és per minut) es desa un sol cop. Les places totals no coincideixen del tot amb les de saba.es (unes quantes menys al servei municipal); les lliures, sí.

**Font secundària: saba.es.** Les fitxes públiques de [saba.es](https://www.saba.es/ca/parking-terrassa) dels tres pàrquings Saba es capturen cada minut des d'abans de trobar el servei municipal, i en tenen l'historial. Es continuen capturant com a contrast i perquè les pàgines `/` i `/saba` en depenen:

| slug | Pàrquing | Places | id Saba |
|---|---|---|---|
| `placa-vella` | Parking Saba Plaça Vella | 297 | 54 |
| `ajuntament-mercat` | Parking Saba Ajuntament Mercat | 237 | 55 |
| `dr-robert` | Parking Saba Dr. Robert | 407 | 53 |

## Arquitectura

```
Cron "* * * * *"  ─► Worker: servei municipal (list) ─► D1 (city_readings, city_parkings)
                 └► Worker: descarrega les 3 fitxes de saba.es ─► D1 (readings)
Cron "7 * * * *"  ─► Worker: agrega les últimes hores ─► D1 (city_hourly, hourly)
Netlify /            ─► dashboard estàtic (public/)
Netlify /api/*, /data/* ─► es passen tal com són al Worker
HTTP /api/*, /data/*  ─► Worker: JSON i CSV des de D1 (cache a la vora)
HTTP /data/AAAA-MM.csv ─► Worker: passa el CSV mensual de la branca data, sense llegir D1
HTTP /               ─► Assets estàtics del Worker: la mateixa còpia del dashboard (public/)
GitHub Action 01:20 UTC ─► branca data: CSV del dia anterior i CSV del mes (data/ i data/city/)
```

Tot el codi és TypeScript en mode estricte.

- `src/index.ts`: Worker (captura de saba.es, agregat, API, crons). Wrangler el compila directament.
- `src/city.ts`: captura i API del servei municipal (`/api/city/*`, `/data/city/*`).
- `src/constants.ts`: constants compartides. Són a part perquè el mòdul principal d'un Worker només pot exportar funcions i handlers: una constant exportada des d'`index.ts` fa que el runtime no arrenqui.
- `shared/api.ts`: contracte de l'API. L'importen tant el Worker (que el produeix) com el dashboard (que el consumeix), de manera que canviar un camp trenca la compilació en lloc del dashboard en execució.
- `web/`: dashboard, en tres pàgines. `parquings.ts` és la dels pàrquings públics (`/parquings`: resum, mapa, estat de cada pàrquing, evolució i dades obertes), amb el servei municipal. `santroc.ts` és la portada (`/`: «Cal un altre pàrquing al centre?», amb les places lliures a prop del Portal de Sant Roc) i `saba.ts` la dels pàrquings Saba (`/saba`: tiles d'estat, ocupació, patró setmanal, descàrregues). Comparteixen `common.ts` (formats, filtres, tooltip), `charts.ts` (gràfics amb [uPlot](https://github.com/leeoniya/uPlot)), `series.ts`, `api.ts` i `style.css`. `esbuild` ho compila a `public/build/`, amb uPlot en un fragment compartit.
- `public/`: les tres pàgines HTML (`index.html`, `parquings.html`, `saba.html`), `_redirects` (`/sant-roc` → `/`) i `datapackage.json`, servits com a assets estàtics, tant per Netlify com pel Worker.
- `netlify.toml`: publicació a Netlify (build i reenviament de `/api/*` i `/data/*` al Worker).
- `migrations/`: esquema D1.
- `test/`: proves del Worker amb el runner de Node (`node --test`), sense cap dependència afegida.
- `local-scraper/`: versió Python autònoma per a qui vulgui capturar en una màquina pròpia.

## Per què: el Portal de Sant Roc

El projecte vol respondre si cal un pàrquing nou al Portal de Sant Roc. Els dos pàrquings a tocar són Ajuntament-Mercat i Plaça Vella (534 places entre tots dos); Dr. Robert és context. La portada del dashboard, [«Cal un altre pàrquing al centre?»](https://parking-terrassa.netlify.app/), mostra, per a aquests dos, les places lliures sumades minut a minut —d'avui o de qualsevol dia passat, i també la mitjana per hora dels últims 7 o 30 dies—, el mínim de cada dia i quants dies i minuts han baixat d'un llindar (10, 25 o 50 places). Si al pitjor moment de cada dia encara queden places, l'oferta actual absorbeix la demanda. Les dades públiques, però, cobreixen els tres pàrquings.

Cauteles: les «places disponibles» de Saba potser només compten les de rotació, i l'ocupació mesura oferta, no si el preu expulsa demanda. Els dies especials (Fira Modernista, Festa Major, Nadal) són els que cal mirar amb més atenció.

## Dades obertes

### Servei municipal (font principal)

CSV amb capçalera, UTF-8, una fila per pàrquing i mesura publicada:

| columna | descripció |
|---|---|
| `timestamp_utc` | instant de la mesura que publica l'Ajuntament, en UTC, amb segons |
| `timestamp_local` | el mateix instant en hora local (Europe/Madrid), ISO 8601 |
| `parking_code` | codi del pàrquing al servei municipal |
| `parking_slug` | nom curt del pàrquing, fixat la primera vegada que es va veure |
| `capacity` | places totals publicades |
| `available` | places lliures |
| `occupied` | `capacity - available` |
| `occupancy_pct` | `100 * occupied / capacity`, una decimal |
| `status` | estat publicat (per exemple, `LIBRE`) |

| ruta | contingut |
|---|---|
| `/data/city/AAAA-MM-DD.csv` | un dia sencer |
| `/data/city/AAAA-MM.csv` | un mes sencer, muntat cada matinada com `/data/AAAA-MM.csv` |
| `/api/city/day/AAAA-MM-DD` | un dia en JSON |
| `/api/city/day/AAAA-MM-DD/series` | el mateix dia agrupat per pàrquing, en la forma de `/api/day/…/series`, amb el codi municipal a `parking_id` |
| `/api/city/latest` | estat de cada pàrquing de la fitxa (els que no publiquen dades, amb nulls), si la mesura és vigent (`live`, menys de 20 minuts) i les últimes 3 h |
| `/api/city/hourly?days=7` | agregat horari, fins a 92 dies |
| `/api/city/parkings` | fitxa: codi, slug, nom, coordenades i id de saba.es si en té |
| `/api/city/days` | dies amb dades |

Una mesura es desa només si és de les últimes sis hores i té places totals i lliures versemblants: així no entren les mesures de fa mesos dels pàrquings aturats. Si el servei no respon o respon una altra cosa, l'error queda a `/api/status`, amb els primers 1.000 caràcters de la resposta.

### saba.es

CSV amb capçalera, UTF-8, una fila per pàrquing i minut:

| columna | descripció |
|---|---|
| `timestamp_utc` | instant de la captura en UTC, truncat al minut |
| `timestamp_local` | el mateix instant en hora local (Europe/Madrid), ISO 8601 |
| `parking_id` | identificador del pàrquing a saba.es |
| `parking_slug` | `placa-vella`, `ajuntament-mercat`, `dr-robert` |
| `capacity` | places totals publicades |
| `available` | places lliures |
| `occupied` | `capacity - available` |
| `occupancy_pct` | `100 * occupied / capacity`, una decimal |

Endpoints (CORS obert):

| ruta | contingut |
|---|---|
| `/data/AAAA-MM-DD.csv` | un dia sencer |
| `/data/AAAA-MM.csv` | un mes sencer. Es munta cada matinada a partir dels CSV diaris (vegeu [el límit de CPU](#desplegament-a-cloudflare)), així que el del mes en curs arriba fins a l'última còpia, normalment ahir; el dia d'avui és a `/data/AAAA-MM-DD.csv` |
| `/api/day/AAAA-MM-DD` | un dia en JSON |
| `/api/day/AAAA-MM-DD/series` | el mateix dia, agrupat per pàrquing i sense camps derivats: `{day, parkings: [{parking_id, parking_slug, points: [[segons Unix, lliures, capacitat], …]}]}`. Pesa unes deu vegades menys; és el que carrega el dashboard |
| `/api/latest` | última lectura de cada pàrquing i sèrie de les últimes 3 h |
| `/api/hourly?days=7` | agregat horari (mitjana, mínim, màxim), fins a 92 dies |
| `/api/heatmap?weeks=8` | ocupació mitjana per dia de la setmana i hora |
| `/api/santroc?days=30&threshold=25` | per dia: mínim de places lliures sumant Ajuntament-Mercat i Plaça Vella, hora del mínim i minuts sota el llindar (10, 25 o 50) |
| `/api/parkings` | fitxa dels pàrquings |
| `/api/days` | dies amb dades |
| `/api/status` | estat de la captura (de totes dues fonts): `healthy`, `issues`, minuts des de l'última lectura de saba.es i del servei municipal (`city_stale_minutes`; avís a partir de 25), lectures d'avui, errors recents i canvis de capacitat. Respon **503** si la captura no va bé. Amb `?totals=1` hi afegeix el total de files (recorre tota la taula) i amb `?html=1`, el tros de pàgina de cada error |
| `/datapackage.json` | descripció del dataset (Frictionless Data Package) |

Si una captura falla per a un pàrquing, aquell minut no hi ha fila; l'error queda registrat i és visible a `/api/status`. Si la pàgina s'ha arribat a descarregar però no se n'ha sabut llegir l'ocupació, se'n desa un tros (1.000 caràcters al voltant del bloc), consultable amb `/api/status?html=1`: els errors es repeteixen a hores concretes de la matinada, quan ningú no els pot mirar en directe, i sense la pàgina no hi ha manera de saber què va servir saba.es.

## Desplegament a Cloudflare

Requisits: Node 18+, compte de Cloudflare (el pla gratuït és suficient).

```bash
npm install
npx wrangler login                                  # obre el navegador
npx wrangler d1 create parking-terrassa             # copia el database_id a wrangler.jsonc
npm run db:migrate                                  # aplica migrations/ a la D1 remota (abans de publicar: /api/status llegeix city_readings)
npm run deploy                                      # typecheck + build + publica Worker, assets i crons
```

Al cap d'un minut, `https://parking.<subdomini>.workers.dev/api/status` ha de mostrar la primera lectura. Per veure els logs en directe: `npm run tail`.

Consum aproximat en el pla gratuït: 1.440 invocacions de cron i unes 6.500 files escrites al dia (4.320 de saba.es i unes 2.000 del servei municipal, que desa cada mesura un sol cop) (límits: 100.000 peticions i 100.000 files escrites).

El límit que costa més de respectar és el de lectures: 5 milions de files al dia, i compta per compte, no per base de dades. La despesa està desacoblada del nombre de visites: **totes** les adreces es guarden a la cache de la vora, amb un temps de vida segons el que canvien (un dia per als dies i mesos tancats, un minut per al dia en curs, una hora per al mes en curs, un minut per a `/api/latest`, un quart d'hora per al que es calcula des de `hourly`). Així, una consulta llegeix de D1 un cop per període i no un cop per visitant. El llistat de dies (`/api/days`) es compta a més des de `hourly`, unes seixanta vegades més petita que `readings`.

La cache, però, no acota la despesa tota sola: el que es paga és **les files de cada fallada de cache pel nombre de fallades**, i el nombre de fallades el fixa el temps de vida (i el nombre de centres de dades), no les visites. El dia en curs és el cas que se n'escapava: amb un minut de vida, `/api/day/AAAA-MM-DD/series` rellegia el dia sencer —fins a 4.320 files— 1.440 vegades al dia i per centre de dades, per afegir-hi tres files noves cada cop. Per això el dia en curs se serveix en dos trossos, amb el tall a una hora UTC en punt:

- el **tancat** (`local_date = dia AND ts < tall`) ja no pot canviar, perquè la captura només escriu el minut en curs. Es guarda a la cache amb el tall a la clau, de manera que es llegeix de D1 un sol cop per hora i l'entrada d'una hora passada no es torna a consultar mai;
- el **viu** (`tall <= ts < final de l'hora que corre`) és de poc més d'una hora de lectures com a màxim, i va per la clau primària `(ts, parking_id)`, un recorregut de rang, no per l'índex de `local_date`, que hauria de repassar totes les files del dia.

El tall no cau a l'hora en punt sinó cinc minuts enrere (`LATE_WRITE_GRACE_S`), per una lectura que arribi tard: la captura de les 13:59 es pot desar a les 14:00 passades (un cron endarrerit, o el reintent de cinc segons quan saba.es no publica les places lliures). Si el tros tancat de les 14:00 ja s'hagués congelat sense ella, aquell minut no es veuria fins a les 15:00; amb el marge cau dins del tros viu, que es recalcula a cada petició, i es manté el comportament d'abans, que es curava sol en un minut. El marge es paga en files: cada minut que s'allarga el tros viu es rellegeix a cada petició, i per això són cinc minuts i no una hora (que hi afegia unes 260.000 files al dia i per centre de dades). `/api/city/day/AAAA-MM-DD/series` fa el mateix amb un marge de quinze minuts: allà la clau és l'hora de la mesura, i el servei municipal la publica uns minuts després de prendre-la. Com que només té una fila per pàrquing cada cinc minuts, el tros viu queda igualment petit.

La unió dels dos és exactament el mateix conjunt de files que la consulta d'abans (`ts < tall` i `ts >= tall` es reparteixen el dia sense solapar-se ni deixar-se res), i `test/day-series-split.test.ts` ho comprova per a cadascun dels 24 talls possibles. El tros viu s'identifica només pel `ts`, cosa que només val si tota l'hora del tall cau dins del mateix dia local; a Europe/Madrid la mitjanit local sempre cau en punt, però `LOCAL_TZ` es pot canviar, així que es comprova als dos extrems de l'hora i, si no es compleix, es torna a la consulta del dia sencer.

Val la pena mirar els temps de vida amb aquesta mateixa idea al cap: el que es calcula des de `hourly` (`/api/hourly`, `/api/heatmap`, `/api/days`) no es pot refrescar més sovint que el cron del minut 7, de manera que qualsevol vida més curta que una hora només repeteix la mateixa consulta sense ensenyar res de nou.

La clau de la cache es construeix amb els paràmetres ja normalitzats i acotats, no amb l'URL tal com arriba: `?days=7`, `?days=07` i `?days=7&x=1` comparteixen entrada. Sense això, n'hi hauria prou amb repetir peticions amb paràmetres inventats per esgotar les lectures del dia.

L'excepció és `/api/status`, que no es cacheja: les seves consultes ja estan acotades i és la superfície de vigilància, que convé sempre fresca. Només se'n cacheja `?totals=1`, l'única variant que recorre tota la taula.

La cache és per centre de dades, així que amb visites repartides l'estalvi és gran però no exacte.

> **On es cacheja de debò, i on no.** La cache de la vora que acabem de descriure no funciona en aquest desplegament, i convé saber-ho abans de raonar-hi:
>
> - **La Cache API no fa res a `workers.dev`.** Cloudflare documenta que les seves operacions [no tenen cap efecte als desplegaments `*.workers.dev`](https://developers.cloudflare.com/workers/cache/limitations/): la cache és de zona i allà seria compartida entre tothom, de manera que només els Workers amb un domini propi hi tenen accés. Com que `wrangler.jsonc` no té cap `route`, cada `cache.match` falla i cada `cache.put` es llença.
> - **Netlify tampoc no cacheja el que fa de proxy.** [No ho fa per defecte](https://docs.netlify.com/build/caching/caching-overview/): cal que la resposta porti `Netlify-CDN-Cache-Control`, i el Worker no l'emet. El `Cache-Control` que sí que posa només el fa servir el navegador.
>
> El que sí que funciona és la **cache en memòria de l'isolat**, que `withCache` consulta abans que la de la vora. Aquesta sí que estalvia lectures a `workers.dev`, però té un abast més curt: és per isolat, no per centre de dades ni global, de manera que cada isolat nou arrenca en fred, i està acotada a `MEMORY_CACHE_MAX` entrades. Amb trànsit sostingut tapa el gruix; amb visites esparses, menys.
>
> Si tot i això s'esgoten les lectures, les dues sortides que queden són emetre `Netlify-CDN-Cache-Control` des del Worker (aprofita el proxy que ja hi ha, i la cache de Netlify és global, no per centre de dades) o posar el Worker a un domini propi (activa la Cache API tal com ja està escrita). Per veure on som, `curl -sI https://<host>/api/parkings` dues vegades: amb la cache de Netlify, `Cache-Status` ha de dir `hit`; amb la de Cloudflare, `cf-cache-status: HIT`.

L'altre límit és el de CPU: 10 ms per petició al pla gratuït. Una resposta que el supera no arriba a sortir del Worker: Cloudflare la talla amb l'error 1102 i el client rep un **503** amb el cos `error code: 1102`, no el 500 dels errors del Worker. Per veure-ho en directe, `npx wrangler tail --format json` mostra `"outcome": "exceededCpu"` i el `cpuTime` de cada petició.

Hi van caure `/api/day` i `/data/AAAA-MM-DD.csv` quan no eren a la cache: es creava un `Intl.DateTimeFormat` per fila, uns 200 ms de CPU per a un dia sencer. Ara la data local es calcula amb un desplaçament d'UTC per hora (`localIso`), i `test/time.test.ts` comprova que no es torni a consultar `Intl` a cada fila. Així i tot, un dia sencer en format llarg (~860 KB) no va sobrat: per això el dashboard demana `/api/day/AAAA-MM-DD/series`, que es genera en un parell de mil·lisegons.

El CSV d'un mes sencer no hi cap de cap manera: són ~130.000 files, i en una prova amb Node només interpretar el resultat de D1 ja costava uns 65 ms, i serialitzar-lo uns 60 més, abans de donar format a cap fila. Per això `/data/AAAA-MM.csv` no es genera al Worker. La GitHub Action que cada matinada desa el CSV del dia anterior a la branca `data` hi munta també el del mes, concatenant-ne els dies, i el Worker només el passa al client: no llegeix cap fila de D1 ni toca el contingut, que viatja comprimit de GitHub al client. La contrapartida és que el mes en curs arriba fins a l'última còpia (normalment ahir) i que un mes sense cap còpia respon 404. L'adreça de la còpia és la variable `DATA_MIRROR_URL` de `wrangler.jsonc`.

Es va descartar muntar el mes al Worker a partir dels dies que ja són a la cache: en un centre de dades que no els tingués, caldria regenerar fins a 31 dies dins la mateixa petició. Repartir-los en invocacions separades (service bindings) tampoc no és una garantia: Cloudflare factura junta la CPU de totes les invocacions d'una petició, no documenta que cadascuna tingui el seu propi límit i n'admet com a màxim 32.

Si tot i així s'esgotessin les lectures, la captura continuaria: només escriu. El que s'aturaria fins a mitjanit UTC és el dashboard, l'API i l'agregat horari.

## Netlify i els bloquejos de LaLiga

Des del febrer del 2025, durant els partits de LaLiga, Movistar, Vodafone, Orange i DIGI bloquegen les adreces IP que LaLiga relaciona amb retransmissions pirates, emparats per una ordre judicial que cobreix fins a la temporada 2026-2027. Moltes són adreces compartides de Cloudflare, i amb cadascuna cauen milers de webs que no hi tenen res a veure. Aquesta n'era una: mentre dura el partit, `parking.terrassa.workers.dev` no carrega des d'una connexió espanyola.

Per això la web pública és a Netlify. Les pàgines (`public/`) es publiquen allà i `netlify.toml` hi reenvia `/api/*` i `/data/*` al Worker. El navegador només es connecta a Netlify; les peticions al Worker les fan els servidors de Netlify, i el bloqueig només s'aplica a les connexions dels clients dels operadors espanyols. Les capçaleres, l'estat (el 503 de `/api/status`) i els paràmetres de la consulta arriben tal com són, i el control de lectures de D1 continua al Worker (amb el matís sobre quina cache hi actua: vegeu l'avís de [Desplegament a Cloudflare](#desplegament-a-cloudflare)). La resta no en depèn: la captura va de Cloudflare a saba.es, D1 és interna i les GitHub Actions corren fora d'Espanya.

Netlify no n'està lliure —també n'hi han bloquejat adreces—, però el gruix és a Cloudflare: segons [OONI](https://ooni.org/post/2026-laliga-collateral/), entre el gener i el juny del 2026 hi eren el 90 % dels dominis afectats. Si algun dia cau l'adreça de Netlify, falla la pàgina, no la captura. El Worker continua servint la seva còpia del dashboard, que queda de reserva.

Posada en marxa, un sol cop:

1. A Netlify, crear un projecte a partir d'aquest repositori de GitHub, amb la branca `main`. Tota la configuració (ordre de build, directori `public`, versió de Node i reenviaments) és a `netlify.toml`: no cal omplir res.
2. Canviar el nom del projecte a `parking-terrassa`, que en fa l'adreça `https://parking-terrassa.netlify.app`. Amb un altre nom, cal canviar l'adreça també en aquest README, a `public/datapackage.json` i a `.github/workflows/health.yml`.
3. En un fork, apunteu els dos `to` de `netlify.toml` al vostre Worker.

Coses a tenir en compte:

- **Límits del pla gratuït**: depenen de quan es va crear el compte de Netlify. Els comptes creats des del 4 de setembre del 2025 van amb crèdits: 300 al mes, i al setembre del 2026 cada publicació a producció en gasta 15, cada GB servit 20 i cada 10.000 peticions 2, incloses les de l'API, que ara passen per Netlify. Si s'acaben, Netlify atura tots els projectes del compte fins al mes següent. Els comptes anteriors conserven el pla antic: 100 GB de trànsit i 300 minuts de build al mes, sense comptar publicacions ni peticions. Per a aquest projecte és molt més ampli, i passar-se al de crèdits no té marxa enrere. Per això `netlify.toml` no torna a publicar si el commit no toca res del que es publica (`public/`, `web/`, `shared/`, dependències), i la feina `Salut de la captura` comprova també que la web respongui.
- **Ordre de publicació**: Netlify publica cada push a `main`, i el Worker es publica pel seu compte (amb `npm run deploy` o amb la integració de Git de Cloudflare), sense cap ordre garantit entre tots dos. Si un canvi toca el contracte de l'API (`shared/api.ts`), publiqueu el Worker abans de fusionar-lo (`npm run deploy` des de la branca), perquè la pàgina nova no demani res que el Worker encara no doni.
- **Previsualitzacions**: cada pull request que toca el dashboard té una adreça de prova a Netlify, amb les dades de producció.
- **Desenvolupament**: durant un partit, des d'Espanya, `npm run dev:prod` tampoc no arriba al Worker; `UPSTREAM=https://parking-terrassa.netlify.app npm run dev:prod` hi arriba a través de Netlify.

## Integritat de les dades

- **Escriptures idempotents**: la clau primària de `readings` és (minut, pàrquing) i s'escriu amb `INSERT OR REPLACE`. Dues execucions del mateix minut no dupliquen res. Els agregats horaris i diaris es recalculen sencers i també són idempotents.
- **Captura independent de les lectures**: la llista de pàrquings és una constant del Worker, de manera que la captura només fa escriptures a D1. Si la quota diària de lectures s'esgotés (el dashboard la consumeix), el dashboard fallaria però les dades es continuarien capturant.
- **Validació**: només s'escriu una fila si la pàgina conté el bloc d'ocupació amb dos enters, la capacitat és versemblant i les places lliures no superen la capacitat. Si no, es registra un error i el minut queda buit, mai amb un valor inventat.
- **Disponibilitat no publicada**: a estones, saba.es serveix el bloc amb la capacitat total sola, sense la meitat de «Places disponibles» —no és un format estrany, és una dada que no han publicat—, en ràfegues d'entre un i cinc minuts. Aquest cas es distingeix dels altres (l'error ho diu: «el bloc no porta 'Places disponibles'») i és l'únic que es reintenta, un sol cop, cinc segons després. Si el segon intent tampoc no la porta, el minut queda buit i es desa el tros de pàgina. Un error HTTP, un temps d'espera o un format desconegut no es reintenten: repetir-los no els arregla.
- **Els forats de l'agregat es tapen sols**: l'agregat horari recalcula les 3 últimes hores a cada execució, però una finestra curta no recupera res: si les lectures no es poden llegir durant unes hores (per exemple perquè s'ha esgotat la quota de D1), aquelles hores no s'agregarien mai i `hourly` —d'on surten el mapa de calor, els gràfics de setmanes i mesos i el llistat de dies— quedaria amb un forat permanent. Per això, un cop al dia, es repassa una finestra de 48 hores.
- **Consultes acotades**: els gràfics de setmanes i mesos llegeixen la taula `hourly`; el panell del Portal de Sant Roc llegeix `daily_santroc` (una fila per dia) i només calcula en viu el dia d'avui. `/api/status`, que es consulta dues vegades cada hora (el cron i la feina de GitHub Actions), també ho està: `MAX(ts)` i `MIN(ts)` van en consultes separades —juntes, SQLite no pot fer servir l'índex i recorre tota la taula— i el recompte de lectures és el del dia, per `idx_readings_local_date`. L'únic recompte total es fa només si es demana amb `?totals=1`. El llistat de dies s'acota pel `hour_ts`: el `LIMIT` sol no evitava res, perquè s'aplica després d'agrupar i la consulta recorria `hourly` sencera (`SCAN`), una mica més cara cada dia que passa; pel `hour_ts`, que és el primer camp de la clau primària, és un recorregut de rang (`SEARCH`). El rang es demana amb un dia de marge i el dia del tall es descarta pel `local_date`: com que el tall és un instant UTC i els dies són locals, aquell dia hi entra a mitges i en sortiria el recompte curt (el `LIMIT` sol no el tapa, perquè només el descartaria si a la finestra hi hagués 401 dies amb dades). Amb dades seguides el resultat és el mateix que abans; si hi ha forats, `/api/days` passa a voler dir «els dies amb dades dels últims 400» i no «els últims 400 dies amb dades».
- **Còpia fora de Cloudflare**: cada matinada una GitHub Action baixa el CSV del dia anterior i el desa a la branca [`data`](https://github.com/marcgallego/parking_terrassa/tree/data) d'aquest repositori. Hi torna a muntar també el CSV del mes (la capçalera una sola vegada i els dies en ordre), que és el que serveix `/data/AAAA-MM.csv`: si algun CSV diari té una capçalera diferent la feina falla, i si hi falta algun dia, ho avisa. Si la branca no existeix (la primera vegada, en un fork o si s'ha esborrat), la feina la crea en lloc de fallar. Va passar el setembre de 2026: la branca es va esborrar en una neteja de branques i, durant més d'una setmana, la còpia va fallar cada dia i `/data/AAAA-MM.csv` responia 404. Els dies que falten es recuperen llançant la feina a mà amb `day` i `until`, el primer i l'últim dia de l'interval (*Run workflow* a la pestanya Actions, o `gh workflow run backup-data.yml -f day=AAAA-MM-DD -f until=AAAA-MM-DD`): els baixa tots, torna a muntar els mesos afectats i ho desa en un sol commit. A més, D1 conserva 30 dies d'historial (Time Travel) per restaurar la base de dades a qualsevol instant amb `wrangler d1 time-travel restore`.
- **La capacitat no es dóna per fixa**: les places totals d'un pàrquing poden canviar (places reservades a abonats, una planta tancada per obres). Cada lectura desa la capacitat que saba.es publicava en aquell moment, de manera que el CSV sempre és fidel. A més, cada hora es reconcilia la fitxa de `parkings` amb la capacitat dominant de les últimes 24 h —cal que hi hagi almenys 60 lectures coincidents, per no oscil·lar amb un minut estrany—, i així `/api/parkings` i el denominador del panell del Portal de Sant Roc no es queden congelats. Cada transició distinta deixa una fila a `capacity_changes`, i `/api/status` avisa mentre la constant `PARKINGS` del Worker no coincideixi amb el que s'està llegint.
- **Vigilància**: `/api/status` respon 503 si fa 15 minuts o més que no s'escriu cap lectura, si hi ha errors de captura a l'última hora o si la capacitat publicada no coincideix amb la que el Worker espera. La feina `Salut de la captura` de GitHub Actions ho consulta cada hora i falla (i per tant avisa) si alguna cosa no va bé. També comprova que la web de Netlify serveixi el dashboard i passi l'API al Worker: si Netlify aturés el projecte (per exemple, en arribar al límit del pla gratuït), la captura continuaria bé i `/api/status` no ho detectaria. Opcionalment, amb `npx wrangler secret put ALERT_WEBHOOK` el Worker envia també un POST a l'URL que li indiqueu. El cos porta el mateix missatge amb els dos noms de camp habituals —`text`, que fan servir Slack i Telegram, i `content`, que fa servir Discord— i l'estat complet imbricat sota `health`. Per a Telegram, l'URL és `https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=<ID>`, amb el testimoni que dóna @BotFather.

Compte: l'avís només s'envia des del manteniment horari i només si alguna cosa va malament, de manera que arriba al minut 7 de cada hora. La feina de GitHub Actions comprova el mateix al minut 5 i, si falla, GitHub ja us avisa per correu; el webhook només val la pena si voleu l'avís en un canal de xat.
- **Migracions**: només afegeixen taules (`CREATE TABLE IF NOT EXISTS`); cap no esborra ni modifica dades. Cal aplicar-les a mà amb `npm run db:migrate` abans de desplegar codi que les necessiti.
- **Mida**: unes 4.320 files al dia, uns 150 MB l'any. El límit d'una base D1 al pla gratuït és de 500 MB, així que hi ha marge per a uns tres anys; després caldria arxivar anys sencers o passar al pla de pagament.

## Desenvolupament local

```bash
npm run db:migrate:local
npm run dev                                          # compila web/ i arrenca http://localhost:8787
npm run dev:prod                                     # pàgines locals amb dades de producció (només lectura) a http://localhost:8788
npm run typecheck                                    # comprova tipus de Worker i web
npm test                                             # proves del Worker (node --test)
npm run check                                        # typecheck + proves + build, el mateix que fa la CI
npm run build                                        # només compila web/ -> public/build/
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"   # dispara una captura
curl "http://localhost:8787/__scheduled?cron=7+*+*+*+*"   # dispara l'agregat horari
```

Els filtres queden a l'URL, de manera que una vista es pot compartir: `/` admet `?srdays=30|90|365` i `?threshold=10|25|50`; `/saba` admet `?range=today|7|30` i `?weeks=4|8|26`. Totes dues admeten `?theme=light|dark`. `/sant-roc` redirigeix a `/`, i els enllaços antics a `/` amb `?range` o `?weeks` porten a `/saba`.

## Proves i integració contínua

Les proves cobreixen les parts pures del Worker i no necessiten ni D1 ni xarxa: `esbuild` compila `test/*.test.ts` i les executa el runner que ja porta Node, sense cap dependència nova.

- `test/parse.test.ts`: el punt on el projecte depèn del format de saba.es, inclosos els casos que han de fallar (bloc absent, pàgina redissenyada, xifres inversemblants).
- `test/time.test.ts`: hora local i horari d'estiu, incloent-hi l'hora que no existeix al març i la que es repeteix a l'octubre. Un error aquí desplaçaria `local_date`/`local_hour` sense fer fallar res.
- `test/csv.test.ts`: la capçalera i l'ordre de les columnes del CSV, que són el contracte públic del dataset.
- `test/series.test.ts`: la preparació de les sèries dels gràfics (`web/series.ts`). Una lectura aïllada que falta no talla la línia, però un forat de captura sí que s'hi veu; i els dies de canvi d'hora fan 23 i 25 hores a l'eix.
- `test/day-series.test.ts`: l'agrupació per pàrquing de `/api/day/AAAA-MM-DD/series`, que és el que carrega el dashboard.

A cada push, la CI fa `npm run check` (tipus, proves i build), executa les proves del scraper de Python i comprova que cap migració no faci operacions destructives.

## Llicència

- Dades: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.ca). Font original: Saba Infraestructures, S.A. Projecte independent, sense relació amb Saba.
- Codi: MIT. Vegeu `LICENSE`.
