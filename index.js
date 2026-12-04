'use strict';

require('dotenv').config();

var fs = require('fs'),
    path = require('path'),
    http = require('http');
const oasTools = require("@oas-tools/core");
const fileUpload = require('express-fileupload');

var keycloakHelperService = require("kommonitor-keycloak-helper");
var kommonitorConfigAllowedRolesPostfixes = process.env.KOMMONITOR_CONFIG_ROLES_POSTFIXES.split(",");
keycloakHelperService.initKeycloakHelper(process.env.KEYCLOAK_AUTH_SERVER_URL, process.env.KEYCLOAK_REALM, process.env.KEYCLOAK_RESOURCE, process.env.KEYCLOAK_CLIENT_SECRET, undefined, undefined, process.env.KOMMONITOR_ADMIN_ROLENAME, kommonitorConfigAllowedRolesPostfixes);

var jsyaml = require('js-yaml');
var cors = require('cors');
var express = require('express');
var serverPort = process.env.PORT;

const options = {
  oasFile: path.join(__dirname, 'api/config-routing.yaml'),
  middleware: {
    swagger: {
      ui: {
        swaggerOptions: {
          spec: jsyaml.load(fs.readFileSync(path.join(__dirname, 'api/oas-file.yaml'), 'utf8'))
        }
      }
    }
  },
};

var app = express();
const topicViews = process.env.TOPIC_VIEWS_ENABLED === 'true'
  ? require('./topic-views/composition.cjs').createComposition(process.env)
  : null;
if (topicViews) app.use((req, res, next) => {
  topicViews.then(service => service.handler(req, res))
    .then(handled => { if (!handled) next(); }).catch(next);
});
app.use(fileUpload());

const corsOptions = {
  exposedHeaders: ['Access-Control-Allow-Origin','Location','Connection','Content-Type','Date','Transfer-Encoding','Origin','X-Requested-With', 'Accept'],
  origin: "*"
};  

// Add headers
app.use(/.*/, cors(corsOptions));

const checkProtection = (req, res, next) => {
  return keycloakHelperService.checkKeycloakProtection(req, res, next, 'POST');
};

const checkProtectionClientConfig = (req, res, next) => {
  return keycloakHelperService.checkKeycloakProtectionClientConfig(req, res, next, 'POST');
};

if (JSON.parse(process.env.KEYCLOAK_ENABLED)) {
  app.use(
    ['/config/client-app-config', '/config/client-keycloak-config', '/config/client-controls-config', '/config/client-start-page'],
    checkProtection
  );

  app.use('/config/client-filter-config', checkProtectionClientConfig);
}

function start(service) {
oasTools.initialize(app, options).then(() => {
  const server = http.createServer(app);
  if (service) require('./topic-views/shutdown.cjs').installShutdown({ server, service, process, logger: console });
  server.listen(serverPort, () => function () {
    console.log('Your server is listening on port %d (http://localhost:%d)', serverPort, serverPort);
    console.log('Swagger-ui is available on http://localhost:%d/docs', serverPort);
  });
});
}
if (topicViews) topicViews.then(start).catch(() => {
  console.error('Topic views startup failed');
  process.exitCode = 1;
});
else start();
