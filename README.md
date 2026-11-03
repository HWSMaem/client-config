# KomMonitor Client Config REST Service

This NodeJS project is part of the [KomMonitor](http://kommonitor.de) spatial data infrastructure. As a simple REST service it stores and serves several configuration files consumed by client applications like **KomMonitor web client**.

**Table of Content**
<!-- TOC depthFrom:1 depthTo:6 withLinks:1 updateOnSave:0 orderedList:0 -->

- [KomMonitor Client Config REST Service](#kommonitor-client-config-rest-service)
	- [Quick Links And Further Information on KomMonitor](#quick-links-and-further-information-on-kommonitor)
	- [Overview](#overview)
	- [Dependencies to other KomMonitor Components](#dependencies-to-other-kommonitor-components)
	- [Installation / Building Information](#installation-building-information)
		- [Configuration](#configuration)
		- [Running the NodeJS KomMonitor Client Config Server](#running-the-nodejs-kommonitor-client-config-server)
		- [Docker](#docker)
	- [How to Contribute](#how-to-contribute)
	- [Branching](#branching)
	- [Third Party Dependencies](#third-party-dependencies)
	- [Contact](#contact)
	- [Credits and Contributing Organizations](#credits-and-contributing-organizations)

<!-- /TOC -->    

## Quick Links And Further Information on KomMonitor
   - [DockerHub repositories of KomMonitor Stack](https://hub.docker.com/orgs/kommonitor/repositories)
   - [KomMonitor Docker Repository including default docker-compose templates and default resource files for keycloak and KomMonitor stack](https://github.com/KomMonitor/docker)
   - [Github Repositories of KomMonitor Stack](https://github.com/KomMonitor)
   - [Github Wiki for KomMonitor Guidance and central Documentation](https://github.com/KomMonitor/KomMonitor-Docs/wiki)
   - [Technical Guidance](https://github.com/KomMonitor/KomMonitor-Docs/wiki/Technische-Dokumentation) and [Deployment Information](https://github.com/KomMonitor/KomMonitor-Docs/wiki/Setup-Guide) for complete KomMonitor stack on Github Wiki
   - [KomMonitor Website](https://kommonitor.de/) 

## Overview
This **Client Config Service** offers REST endpoints to store and fetch configuration files consumed by the KomMonitor **web client** component. Thus it enables dynamic modification of configuration settings within dedicted administration pages of the **web client**. Three configuration files exist within the folder `./configStorage`, each using a non-changeable name for update/retrieval via REST endpoint:

1. general application settings stored in `./configStorage/webClientAppConfig.js`
2. Keycloak connection parameters stored in `./configStorage/webClientKeycloakConfig.js` 
3. group-based app element visibility settings to hide certain app functions/elements for non-authorized users/groups in `./configStorage/webClientControlsConfig.js`
4. global filter definitions for grouping topics, indicator and georesources in `./configStorage/webClientFilterConfig.js`

The respective content of each file may change over time. Please refer to the documentation of the [KomMonitor Web Client component](https://github.com/KomMonitor/web-client) to inspect each config file options or get hints on how to adjust contents. 

The described REST operations are specified using [Swagger/OpenAPI v3](https://swagger.io). The corresponding ```openapi.yaml``` containing the REST API specification is located at ```api/openapi.yaml```. To inspect the REST API you may use the online [Swagger Editor](https://editor.swagger.io/) or, having access to a running instance of the **KomMonitor Client Config REST API** simply navigate to ```<pathToDeyployedInstance>/docs```, e.g. ```localhost:8088/docs```.

The service is implemented as a NodeJS server application.

## Dependencies to other KomMonitor Components
Since version 2.0.0 KomMonitor Client Config service requires **Keycloak** for authenticated access to POST requests. Only KomMonitor administrators shall be allowed to call the POST endpoints of this service. Within the Keycloak realm the **client-config** component must be integrated as a realm client with access type ***confidential*** so that a keycloak secret can be retrieved and configured.
The **client config** component itself is required by **Web client** component.


## Installation / Building Information
Being a NodeJS server project, installation and building of the service is as simple as calling ```npm install``` to get all the node module dependencies, then configure the service by adjusting the variables in ``` env.js ``` and eventually run `npm start`. This will start the service per default on `localhost:8088`. Even Docker images can be acquired with ease, as described below. However, depending on your environment configuration aspects have to be adjusted first.

### Configuration
Similar to other **KomMonitor** components, some settings are required, especially to adjust connection details to other linked services to your local environment. This NodeJS app makes use of `dotenv` module, which parses a file called `.env` located at project root when starting the app to populate its properties to app components.

#### .env - Configure Deployment Details of other Services
The central configuration file is located at [.env](./.env). Several important aspects must match your target environment when deploying the service. These are:

```yml

# server port
PORT=8088 
# enable/disable keycloak
KEYCLOAK_ENABLED=true 
# keycloak realm name
KEYCLOAK_REALM=kommonitor 
# keycloak target URL inlcuding /auth/
KEYCLOAK_AUTH_SERVER_URL=http://localhost:8080/auth/
# keycloak client name 
KEYCLOAK_RESOURCE=kommonitor-client-config
# keycloak client secret using access type confidential 
KEYCLOAK_CLIENT_SECRET=keycloak-secret 
# name of kommonitor admin role within keycloak - default is 'kommonitor-creator'
KOMMONITOR_ADMIN_ROLENAME=kommonitor-creator 

```

After adjusting the configuration to your target environment, you may continue to build and run the service as described next.

### Running the NodeJS KomMonitor Client Config Server
#### Local Manual Startup and Shutdown
Make sure you have installed all node dependencies by calling `npm install`. The to locally start the server
enter command `npm start` from the project root, which will launch the app and serve it according to port
setting at `localhost:<PORT>` (per default `localhost:8088`). In a browser call ``localhost:<PORT>/docs`` to
inspect the REST API. To shutdown simply hit `CTRL+c` in the terminal.

### Docker
The **KomMonitor Client Config** component can also be build and deployed as Docker image 
(i.e. `docker build -t kommonitor/client-config:latest .`). The project contains the associated `Dockerfile`
and an exemplar `docker-compose.yml` on project root level. The Dockerfile contains a
`RUN npm install --production` command, so necessary node dependencies will be fetched on build time.

The exemplar [docker-compose.yml](./docker-compose.yml) file specifies only a the **web client** and
**client config service** components of the KomMonitor stack

### Exemplar docker-compose File with explanatory comments

Only contains subset of whole KomMonitor stack to focus on the config parameters of this component. See
separate [KomMonitor docker repository](https://github.com/KomMonitor/docker) for full information on launching
all KomMonitor components via docker.

```yml

version: '2.1'

networks:
  kommonitor:
      name: kommonitor

services:
  
  # web map client - main user interface of KomMonitor
    kommonitor-client:       
      image: 'kommonitor/web-client'
      container_name: kommonitor-client
      #restart: unless-stopped
      volumes:
       - ./client/config-storage-server.json:/usr/share/nginx/html/config/config-storage-server.json    # mount config for client-config-service 
      ports:
        - 8089:80
      networks:
       - kommonitor

    # simple REST service that stores and serves various config files for KomMonitor clients (i.e. web-client)   
    kommonitor-client-config:          
      image: 'kommonitor/client-config'
      container_name: kommonitor-client-config
      #restart: unless-stopped
      ports:
        - 8088:8088
      networks:
       - kommonitor 
      volumes:
       - client_config_storage:/code/configStorage        # persist web client config files on disk
      environment:
       - PORT=8088  

```

### How to Contribute
The technical lead of the whole [KomMonitor](http://kommonitor.de) spatial data infrastructure currently lies at the Bochum University of Applied Sciences, Department of Geodesy. We invite you to participate in the project and in the software development process. If you are interested, please contact any of the persons listed in the [Contact section](#contact):

### Branching
The `master` branch contains latest stable releases. The `develop` branch is the main development branch that will be merged into the `master` branch from time to time. Any other branch focuses certain bug fixes or feature requests.

### Zentrale Themenansichten und Medien

Aktivieren mit `TOPIC_VIEWS_ENABLED=true`, sonst bleibt der Dienst unverändert.
Die zusätzliche API liegt unter `/api/topic-views`, vor Uploadparser und Bestands-CORS.
Die Laufzeit benötigt globales WebCrypto, lokal geprüft mit Node.js 24.16.0.
Pflicht sind `TOPIC_VIEWS_DATA_DIR` (absolutes, dauerhaftes Datenverzeichnis),
`TOPIC_VIEWS_JWT_ISSUER` (exakter Issuer) und `TOPIC_VIEWS_JWKS_URL` (separate JWKS-URL).
Im Container muss das persistente Datenverzeichnis für den Dienstbenutzer `node` beschreibbar sein.
Zusätzlich `TOPIC_VIEWS_JWT_AUDIENCE` oder `TOPIC_VIEWS_JWT_AZP` setzen.
Sind beide gesetzt, müssen beide passen. Bearer-JWTs werden mit RS256 geprüft.
`TOPIC_VIEWS_CORS_ORIGINS` enthält kommaseparierte exakte Origins ohne Pfad, standardmäßig keine.
`KOMMONITOR_ADMIN_ROLENAME` ist bei aktiviertem Modul Pflicht und benennt die globale Admin-Realmrolle.
Die bestehenden Realmrollen `<organisation>.unit-resources-creator` und `<organisation>.client-resources-creator` bestimmen die verwalteten Organisationen; `groups` liefert Mitgliedschaften über den letzten Pfadteil.
Jede Ansicht gehört genau einer Organisation. Ressourcenverwalter wählen beim Anlegen aus ihren verwalteten Organisationen (`ownerOrganization`, bei genau einem Kandidaten automatisch).
Globale Admins müssen `ownerOrganization` explizit angeben und dürfen jede nichtleere Organisation wählen, auch ohne Gruppenmitgliedschaft oder Ressourcenrolle.
Die geschützten CRUD- und Medienendpunkte bleiben auf Mitglieder und Ressourcenverwalter dieser Organisation sowie globale Admins begrenzt. Diese bisherigen Schreibrechte bleiben unverändert.
POST und PUT speichern den Arbeitsstand mit content.published=false und content.isPublic=false. PUT erhält die bestehende Publikation einschliesslich Snapshotrevision und Sichtbarkeit. Die gewünschte Sichtbarkeit steht getrennt in publication.desiredPublic und wird über isPublic neben content gespeichert. Kennung und ACL bleiben gemeinsam.

Der geschützte Envelope enthält zusätzlich publication={version:2,desiredPublic:Boolean,snapshot:null|{revision,content}}. content ist immer der Arbeitsstand. Nur snapshot ist veröffentlicht. Leser- und Medienrouten verwenden ausschließlich den Snapshot. Das Löschen eines dort verwendeten Bildes bleibt auch nach Entfernen im neueren Arbeitsstand gesperrt.

POST /api/topic-views/:id/publication benötigt version=2,expectedRevision,published. Zum Veröffentlichen sind aktueller unveröffentlichter content und optional isPublic erforderlich. Der Dienst validiert diesen Inhalt und speichert Arbeitsstand, Snapshot, Sichtbarkeit und Revision in einem Compare-and-Swap. Rückziehen sendet published=false ohne content, entfernt nur den Snapshot und erhält Arbeitsstand und gewünschte Sichtbarkeit. Erfolg liefert 200 und den geschützten Envelope. Fremde Objekte liefern 404, veraltete Revisionen 409 CONFLICT. Unsichere Antworten erlauben keine blinde Wiederholung. Neue Ansichten können mit POST der Sammlung,version=2,published=true,isPublic,content in einem Insert geprüft und veröffentlicht werden.

Neue Frontend-Schreibanforderungen senden version=2. Alte Dienste lehnen diese erweiterten Anforderungen ab, kein Fallback. Alte fünfteilige Envelopes werden ausschließlich im Speicher normalisiert, ohne Bestandsänderung. Erst ein beauftragtes Speichern schreibt das neue Format mit publicationJson. Alte Dienste lehnen dieses Format ab. Ein Rückwechsel erfordert ein passendes altes Offlinebackup in einem getrennten Restoreziel. Neue Backups tragen Manifestversion2, Restore akzeptiert die bekannten Versionen1 und2 und prüft beide Inhalte. Unbekannte Speicher-/Publikationsversionen werden abgewiesen.

Die serverseitige Pflichtprüfung entspricht der bestehenden Redaktion. `question`, `teaser`, `leadIndicator`, `spatialLevel`, `keyStatement` und `owner` müssen nichtleer sein. Unbekannte Platzhalter der Kernaussage werden abgewiesen. Ein vorhandener Medienblock benötigt nichtleere `caption` und `altText`. Angegebene externe Medienadressen müssen sichere HTTP-, HTTPS- oder relative Adressen sein. Video mit `source` benötigt eine gültige `captionsFile`. Zentrale Medien müssen unter derselben Ansicht existieren und zum angegebenen `contentType` passen. Fehler liefern `400 PUBLICATION_INVALID` mit `error.fields` als Feldnamenliste, ohne den Entwurf zu ändern. Unvollständige Entwürfe bleiben speicherbar. Medienplatzhalter ohne Adresse belegen keine Rechte an realem Material.

Optionales `timeSeriesSource` ist entweder `{kind:"regional-reference", indicatorId, field, label}` mit `field` gleich `regionalSum` oder `regionalAverage`, oder `{kind:"area", indicatorId, spatialLevelId, areaId, label}`. Alle Kennungen und die Beschriftung sind nichtleere Texte, `indicatorId` muss zu `leadIndicatorId` passen. Zusätzliche Quellfelder sind unzulässig. Ohne Quelle entsteht keine serverseitig erfundene Stadtzuordnung.

Die Kernaussage erlaubt dieselben Platzhalternamen wie der Datenresolver im Editor. Dazu gehören `veraenderungsEinheit` sowie die kategorialen Namen `stufen`, `ersteStufe`, `ersteStufeAnzahl`, `letzteStufe`, `letzteStufeAnzahl`, `haeufigsteStufe` und `haeufigsteStufeAnzahl`. Der automatisch erzeugte Satz "Die Gebietsanzahl je gelieferter Stufe beträgt {stufen}." ist damit veröffentlichbar. Unbekannte Namen bleiben unzulässig; der Dienst erfindet keine Datenwerte für diese Vorlagen.

JSON-Anforderungen bleiben auf 1048576 Bytes begrenzt. Zusätzlich werden vor jedem Insert oder Compare-and-Swap die tatsächlich zu speichernden JSON-Felder für Arbeitsstand und Publikation einzeln gegen die unveränderte Lesegrenze von 1048576 Zeichen geprüft, einschließlich serverseitiger Kennung, Prüfdatum und Snapshotmetadaten. Eine Überschreitung liefert `413 ENVELOPE_TOO_LARGE` vor dem Schreiben; bestehender Entwurf, Snapshot und Revision bleiben erhalten. Der Storeencoder prüft dieselbe Grenze auch bei direkter Adapternutzung. Das Speicherformat und die bestehende Backup-/Migrationskompatibilität ändern sich dadurch nicht.

Nur die folgenden Leserendpunkte erlauben anonymes Lesen. Sie unterstützen ausschließlich GET und OPTIONS. Ein vorhandenes ungültiges oder abgelaufenes Token ergibt weiterhin 401, ein Authentifizierungsdienstausfall 503. Fehlende, unveröffentlichte und unberechtigte Einzelansichten sind einheitlich 404.

- `GET /api/topic-views/published` liefert ein Array zulässiger veröffentlichter Ansichten.
- `GET /api/topic-views/published/:id` liefert die veröffentlichte Einzelansicht.
- Beide liefern ausschließlich `{id, revision, content}`, ohne `ownerId` oder `permissions`. Anonyme Leser sehen nur ausdrücklich `isPublic=true` veröffentlichte Inhalte. Authentifizierte Leser sehen zusätzlich organisationsgebundene Veröffentlichungen gemäß den bisherigen Organisationsrechten. Öffentliche Leserrechte vermitteln niemals Schreibrechte oder Zugriff auf geschützte Entwürfe.
- `GET /api/topic-views/published/:id/media/:mediaId` liefert nur das in dieser zulässigen Ansicht tatsächlich referenzierte zentrale Medium als Bildbytes. Die Frontendform ist `content.media={kind:"image", caption, altText, media:{kind:"central", mediaId, contentType}}`, wobei fehlendes äußeres `kind` ebenfalls Bild bedeutet. Die bisherige direkte Form `content.media={kind:"central", mediaId, contentType, caption, altText}` bleibt kompatibel. Eine gespeicherte Medienkennung allein genügt nicht. Es gibt keinen öffentlichen Medienindex oder Upload.

Auch `GET /api/topic-views/published/:id/design` folgt den Leserechten der Veröffentlichung. Die Verwaltungsrouten und die Designauflösung sind im [HTTP-Vertrag für Organisationsdesign](docs/organization-design.md) beschrieben.

Alle Antworten verwenden `no-store`. Entwurfsspeichern erhält die bisher veröffentlichte Fassung unter dem stabilen Leserlink. Erst eine erfolgreiche bewusste Veröffentlichung ersetzt diesen Snapshot. Ausdrückliches Zurückziehen entfernt den Snapshot und macht den Leserlink nicht verfügbar. Die Veröffentlichung erweitert keine Rechte an Fachdaten des Data Management. Bereits heruntergeladene Dateien lassen sich nicht zurückrufen.
Uploads erzeugen weiterhin unveränderliche neue Medienkennungen. Die unabhängige Löschung einer noch im veröffentlichten Snapshot verwendeten zentralen Medienreferenz wird mit `409 MEDIA_IN_USE` abgewiesen. Das gilt auch nach Entwurfsspeichern oder Entfernen im neueren Arbeitsstand. Erst wenn keine veröffentlichte Fassung das Bild mehr verwendet, etwa nach ausdrücklicher Rücknahme oder Veröffentlichung eines anderen Mediums, kann es berechtigt gelöscht werden. Referenzprüfung, Veröffentlichung und Medienmutation liegen in derselben vorhandenen Requestwarteschlange. Nicht mehr referenzierte Dateien bleiben bis zur berechtigten Löschung erhalten; es gibt keine zusätzliche automatische Bereinigung. Die Ansichtslöschung entfernt wie bisher auch ihre Medien.
`TOPIC_MEDIA_MAX_BYTES` hat die Vorgabe 5242880, `TOPIC_MEDIA_MAX_PER_VIEW` die Vorgabe 50.
Uploads sind Rohbytes mit exakt `image/png`, `image/jpeg` oder `image/webp` und passenden Magic Bytes.
JSON-Bodies für Ansichten sind auf 1048576 Bytes begrenzt.
Ansichten liegen in `views.db`, Medien samt JSON-Metadaten unter `media/<viewId>/<mediaId>`.
Das Datenverzeichnis gehört genau einem Prozess. Schreibvorgänge werden serialisiert.
Uploads verwenden ausschließlich `.upload-<mediaId>` als Zwischenverzeichnis. Die finale JSON-Datei veröffentlicht das vollständige Dateipaar.
Löschen benennt die JSON-Datei zunächst in `.delete-<mediaId>.json` um. Unterbrochene Vorgänge werden vor Zugriff und beim Start wiederaufgenommen.
Unveröffentlichte Uploads werden entfernt, veröffentlichte gültige Dateipaare bleiben erhalten. Unbekannte Dateien und beschädigte veröffentlichte Daten führen weiterhin zu einem Speicherfehler.
Das ist Wiederaufnahme nach Prozessabbruch, keine nachgewiesene Stromausfallgarantie für Verzeichniseinträge.
Für Sicherung und Restore zuerst den Dienst stoppen und währenddessen gestoppt lassen.
Bei aktiviertem Modul behandeln `SIGTERM` und `SIGINT` den geordneten Abschluss. Der HTTP-Server nimmt keine neuen Verbindungen an, laufende Antworten werden abgewartet, dann wird der Store geschlossen und kompakt geschrieben.
Erst die Meldung `Topic views shutdown complete` bestätigt den erfolgreichen Abschluss. Bei `Topic views shutdown failed` endet der Prozess mit Fehlerstatus, eine Sicherungsfreigabe ist daraus nicht ableitbar.
Der Betreiber muss sicherstellen, dass das Signal den Node-Prozess erreicht, und auf dessen Ende warten. Hängende Anfragen können den Abschluss verzögern.
`node topic-views/backup-cli.cjs backup <absolutes Datenverzeichnis> <neues Sicherungsverzeichnis> --offline-confirmed`
`node topic-views/backup-cli.cjs restore <absolutes Sicherungsverzeichnis> <neues Datenverzeichnis> --offline-confirmed`
Die gemeinsame Sicherung prüft Ansichten und Medien mit SHA-256, vorhandene Ziele bleiben geschützt.
Sicherung und Restore verändern ihre Quelle nicht. Ausstehende Upload- oder Löschmarker führen zum Abbruch. In diesem Fall zuerst den Dienst bewusst zur Wiederaufnahme starten und anschließend wieder geordnet schließen, dann erneut sichern.
Die Offlinebestätigung ersetzt keine prozessübergreifende Sperre. Unvollständige Ziele nach Fehlern prüfen.
Sicherung und Restore akzeptieren Entwürfe und veröffentlichte Datensätze. Für einen Rückwechsel auf eine alte strikt entwurfsgebundene Dienstfassung ist ein zu dieser Fassung passendes Backup erforderlich. Dienst und Frontend werden deshalb als passendes Versionspaar ausgeliefert; es gibt keine automatische Bestandsveröffentlichung oder Massenmigration.
Kein Multipart-Upload, keine Bilddekodierung und keine Mehrprozessunterstützung. Externe Medienadressen werden auf Eignung geprüft, weder serverseitig geladen noch auf Erreichbarkeit oder Nutzungsrechte bestätigt. TLS, Proxygrenzen und Betriebsfreigabe bleiben Betreiberaufgaben.

Bei jeder erfolgreichen bewussten Veröffentlichung setzt der Server lastReviewed in Arbeitsstand und Snapshot auf den aktuellen ISO-Kalendertag in Europe/Berlin. Die Uhr ist serverseitig, unabhängig von Clientdatum und Clientzeitzone. Entwurfsspeichern und Zurückziehen erhalten das bisherige Datum. Abgewiesene Anfragen ändern es nicht. Historische Rohwerte bleiben in Entwürfen erhalten und werden bei der Veröffentlichung vor der Validierung ersetzt. Das Feld wird fachlich durch die ausdrückliche Bestätigung der Redaktion legitimiert.

## Third Party Dependencies
We use [license-checker](https://www.npmjs.com/package/license-checker) to gain insight about used third party libs. I.e. install globally via ```npm install -g license-checker```, navigate to root of the project and then perform ```license-checker --json --out ThirdParty.json``` to create/overwrite the respective file in JSON format.

## Contact
|    Name   |   Organization    |    Mail    |
| :-------------: |:-------------:| :-----:|
| Christian Danowski-Buhren | Bochum University of Applied Sciences | christian.danowski-buhren@hs-bochum.de |
| Andreas Wytzisk  | Bochum University of Applied Sciences | Andreas-Wytzisk@hs-bochum.de |

## Credits and Contributing Organizations
- Department of Geodesy, Bochum University of Applied Sciences
- Department for Cadastre and Geoinformation, Essen
- Department for Geodata Management, Surveying, Cadastre and Housing Promotion, Mülheim an der Ruhr
- Department of Geography, Ruhr University of Bochum
- 52°North GmbH, Münster
- Kreis Recklinghausen

