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

### Central topic views and media

Set `TOPIC_VIEWS_ENABLED=true` to enable the service extension. With it disabled, the service behaves as before.
The additional API is mounted at `/api/topic-views`, before the upload parser and existing CORS handler.
The runtime requires global WebCrypto and has been tested locally with Node.js 24.16.0.
Set `TOPIC_VIEWS_DATA_DIR` to an absolute, persistent data directory, `TOPIC_VIEWS_JWT_ISSUER` to the exact issuer and `TOPIC_VIEWS_JWKS_URL` to the separate JWKS URL.
In a container, the service user `node` must be able to write to the persistent data directory.
Set `TOPIC_VIEWS_JWT_AUDIENCE` or `TOPIC_VIEWS_JWT_AZP`. If both are set, both must match. The service verifies bearer JWTs with RS256.
`TOPIC_VIEWS_CORS_ORIGINS` lists comma-separated exact origins without paths and defaults to an empty list.
When the module is enabled, `KOMMONITOR_ADMIN_ROLENAME` must name the global administrator realm role.
The existing realm roles `<organisation>.unit-resources-creator` and `<organisation>.client-resources-creator` determine which organizations a user manages. Memberships come from the last path segment of each entry in `groups`.
Each view belongs to exactly one organization. When creating a view, resource managers choose an `ownerOrganization` from the organizations they manage. A sole candidate is selected automatically.
Global administrators must specify `ownerOrganization` explicitly and may choose any nonempty organization, even without membership or a resource role.
The existing write permissions on protected CRUD and media endpoints cover members and resource managers of the owner organization and global administrators.
POST and PUT save the draft with `content.published=false` and `content.isPublic=false`. PUT retains any existing publication, including its snapshot revision and visibility. Set `isPublic` alongside `content` to store the desired visibility separately in `publication.desiredPublic`. The draft and publication share an ID and ACL.

The protected response envelope also contains `publication={version:2,desiredPublic:Boolean,snapshot:null|{revision,content}}`. Its top-level `content` always holds the draft. Only the snapshot is published. Reader and published media routes use the snapshot exclusively. An image it references cannot be deleted, even after removal from a newer draft.

`POST /api/topic-views/:id/publication` requires `version=2`, `expectedRevision` and `published`. To publish, include the current unpublished `content` and optionally `isPublic`. The service validates the content and saves the draft, snapshot, visibility and revision in one compare-and-swap operation. To withdraw, send `published=false` without `content`. This removes only the snapshot and retains the draft and desired visibility. Success returns HTTP 200 and the protected envelope. Objects outside the caller's access return 404 and stale revisions return `409 CONFLICT`. Do not retry blindly after an uncertain response. To validate and publish a new view in one insert, POST to the collection with `version=2`, `published=true`, `isPublic` and `content`.

New frontend write requests send `version=2`. Older services reject these extended requests and there is no fallback. The service normalizes legacy five-part envelopes in memory. Only an explicit save writes the new format with `publicationJson`. Older services reject this format. Rolling back requires a compatible older offline backup restored to a separate destination. New backups use manifest version 2. Restore accepts versions 1 and 2 and validates the contents of both. Unknown storage or publication versions are rejected.

Server-side publication checks match the existing editor requirements. The fields `question`, `teaser`, `leadIndicator`, `spatialLevel`, `keyStatement` and `owner` must be nonempty. The service rejects unknown key statement placeholders. A media block requires nonempty `caption` and `altText`. External media addresses, if supplied, must be safe HTTP, HTTPS or relative URLs. A video with a `source` requires a valid `captionsFile`. Central media must exist under the same view and match the specified `contentType`. Failure returns `400 PUBLICATION_INVALID` with the field names in `error.fields` and leaves the draft intact. Incomplete drafts can still be saved. Media placeholders without an address do not establish rights to actual material.

The optional `timeSeriesSource` is either `{kind:"regional-reference", indicatorId, field, label}` with `field` set to `regionalSum` or `regionalAverage`, or `{kind:"area", indicatorId, spatialLevelId, areaId, label}`. All IDs and the label must be nonempty strings, and `indicatorId` must match `leadIndicatorId`. Extra source fields are rejected. If the source is omitted, the server does not infer a city.

Key statements accept the same placeholders as the editor's data resolver, including `veraenderungsEinheit` and the categorical names `stufen`, `ersteStufe`, `ersteStufeAnzahl`, `letzteStufe`, `letzteStufeAnzahl`, `haeufigsteStufe` and `haeufigsteStufeAnzahl`. The generated sentence "Die Gebietsanzahl je gelieferter Stufe beträgt {stufen}." can therefore be published. Unknown names are rejected. The service does not invent data values for templates.

JSON requests are limited to 1048576 bytes. Before each insert or compare-and-swap, the service also checks the draft and publication JSON fields individually against the existing read limit of 1048576 characters, including the server-assigned ID, review date and snapshot metadata. An oversized field returns `413 ENVELOPE_TOO_LARGE` before writing and preserves the existing draft, snapshot and revision. The store encoder enforces the same limit for direct adapter calls. This preserves the storage format and backup and migration compatibility.

Only the reader endpoints below allow anonymous reads. They support GET and OPTIONS only. An invalid or expired token returns 401, and an authentication service outage returns 503. Individual views that are missing, unpublished or inaccessible all return 404.

- `GET /api/topic-views/published` returns an array of published views accessible to the caller.
- `GET /api/topic-views/published/:id` returns an individual published view.
- Both expose only `{id, revision, content}` and omit `ownerId` and `permissions`. Anonymous readers see only content explicitly published with `isPublic=true`. Authenticated readers can also see organization-specific publications under the existing organization permissions. Public read access grants neither write access nor access to protected drafts.
- `GET /api/topic-views/published/:id/media/:mediaId` returns image bytes only for central media actually referenced by that accessible view. The frontend uses `content.media={kind:"image", caption, altText, media:{kind:"central", mediaId, contentType}}`. Omitting the outer `kind` also denotes an image. The existing direct form `content.media={kind:"central", mediaId, contentType, caption, altText}` is still supported. A stored media ID alone is insufficient. There is no public media index or upload endpoint.

`GET /api/topic-views/published/:id/design` also applies the publication's read permissions. See the [organization design HTTP contract](docs/organization-design.md) for administration routes and design resolution.

All responses use `no-store`. Saving a draft keeps the published version available at its stable reader URL. Only a successful explicit publication replaces the snapshot. Explicit withdrawal removes the snapshot and makes the reader URL unavailable. Publication grants no additional access to Data Management resources. Previously downloaded files cannot be recalled.

Uploads create new, immutable media IDs. Deleting central media still referenced by a published snapshot returns `409 MEDIA_IN_USE`, even after saving a draft or removing the reference from a newer draft. Authorized users can delete the image once no published version references it, for example after withdrawal or publication with different media. Reference checks, publication and media mutations use the same existing request queue. Unreferenced files remain until an authorized deletion. There is no additional automatic cleanup. Deleting a view also deletes its media.
`TOPIC_MEDIA_MAX_BYTES` defaults to 5242880 and `TOPIC_MEDIA_MAX_PER_VIEW` to 50.
Uploads contain raw bytes with exactly one of the content types `image/png`, `image/jpeg` or `image/webp` and matching magic bytes.
JSON bodies for views are limited to 1048576 bytes.
Views are stored in `views.db` and media with their JSON metadata in `media/<viewId>/<mediaId>`.
Exactly one process owns the data directory and writes are serialized.
Uploads use only `.upload-<mediaId>` as their staging directory. The final JSON file publishes the complete file pair.
Deletion first renames the JSON file to `.delete-<mediaId>.json`. Interrupted operations resume before access and at startup.
Recovery removes unpublished uploads and retains valid published file pairs. Unknown files and corrupt published data cause a storage error.
Recovery covers process termination. Durability of directory entries after power loss has not been verified.

Stop the service before backup or restore and keep it stopped throughout.
When the module is enabled, `SIGTERM` and `SIGINT` initiate graceful shutdown. The HTTP server stops accepting connections, waits for in-flight responses, then closes and compacts the store.
Wait for `Topic views shutdown complete` to confirm success. After `Topic views shutdown failed` the process exits with an error and it is unsafe to proceed with backup.
The operator must ensure the signal reaches the Node process and wait for it to exit. Stalled requests may delay shutdown.

```sh
node topic-views/backup-cli.cjs backup <absolute-data-directory> <new-backup-directory> --offline-confirmed
node topic-views/backup-cli.cjs restore <absolute-backup-directory> <new-data-directory> --offline-confirmed
```

Backup verifies views and media together using SHA-256 and protects existing destinations.
Backup and restore leave their source intact and abort if upload or deletion markers are pending. In that case, explicitly restart the service for recovery, shut it down gracefully and retry the backup.
Offline confirmation does not provide a cross-process lock. Inspect incomplete destinations after a failure.
Backup and restore accept drafts and published records. Rolling back to an older, draft-only service requires a backup compatible with that version. The service and frontend are therefore shipped as a matching pair. Existing records are neither published automatically nor migrated in bulk.
Multipart uploads, image decoding and multiple processes are unsupported. The service validates external media addresses for suitability without fetching them or verifying availability or usage rights. The operator is responsible for TLS, proxy limits and approval for operation.

On every successful explicit publication, the server sets `lastReviewed` in the draft and snapshot to the current ISO calendar date in Europe/Berlin. It uses the server clock, independently of the client's date and time zone. Saving a draft or withdrawing publication preserves the previous date. Rejected requests leave it intact. Drafts retain historical raw values until publication replaces them before validation. The editor's explicit confirmation authorizes the review date.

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

