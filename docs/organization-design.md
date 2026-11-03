# Organisationsdesign

Das Organisationsdesign verwendet denselben aktivierten Service, JWT-Prüfer und CORS-Ursprungskatalog wie Themenansichten. Der Adapter verarbeitet die Routen vor den globalen Upload- und CORS-Handlern. Ohne aktivierte Themenansichten werden keine zusätzlichen Routen registriert. Es werden keine neuen Umgebungsvariablen oder Abhängigkeiten benötigt.

## HTTP-Vertrag

- GET /api/organization-designs liefert nach Authentifizierung ein Objekt mit organizations als Stringliste und globalAdmin als Boolean. Die Liste enthält ausschließlich Organisationen aus expliziten Rollen mit dem Suffix unit-users-creator oder client-users-creator, dedupliziert und sortiert. Der konfigurierte globale Administrator erhält zusätzlich globalAdmin gleich true. Für diesen Fall wird keine vollständige Organisationsliste erfunden.
- GET /api/organization-designs/encodedOrg liefert revision als String oder null und design als Objekt oder null. encodedOrg muss genau mit encodeURIComponent erzeugt sein. Organisationsnamen bleiben Strings, werden nicht als Dateipfade verwendet und haben maximal 1024 Zeichen ohne Steuerzeichen oder äußere Leerzeichen.
- PUT auf dieselbe Organisationsroute erwartet ausschließlich expectedRevision und design. expectedRevision ist null für einen noch nie gespeicherten Datensatz, andernfalls die zuletzt gelesene UUID. Die Antwort enthält die neue revision und das geprüfte design.
- DELETE auf dieselbe Organisationsroute erwartet ausschließlich expectedRevision. Die Antwort enthält eine neue revision und design gleich null. Auch das Zurücksetzen eines bisher ungespeicherten Designs erzeugt eine Revision.
- GET /api/topic-views/published/id/design prüft dieselben Publishedleserechte wie die vorhandene veröffentlichte Einzelansicht. Öffentliche Veröffentlichungen erlauben anonyme Leser. Bei mitgesendeter ungültiger Authentifizierung gibt es keinen anonymen Rückfall.
- GET /api/topic-views/id/design prüft die bestehenden geschützten Objektleserechte. Beide Themenrouten liefern ausschließlich revision und design. Die Organisation wird intern aus der unveränderlichen Owner-ACL aufgelöst. Organisation, Benutzer und Berechtigungen werden nicht ausgegeben.

Die aufgelöste Gestaltung ist der aktuelle Stand der Ownerorganisation. Sie ist unabhängig von der Veröffentlichungsrevision der Themenansicht. Der bestehende Readerenvelope mit id, revision und content bleibt unverändert.

Schreibkonflikte werden atomar mit HTTP 409 und Fehlercode CONFLICT abgewiesen. Eine alte Revision oder null kann einen Tombstone nicht überschreiben. Das Frontend muss nach einem Konflikt erneut lesen. Nach einem Reset muss es die neue Tombstonerevision für das nächste Speichern verwenden.

Die Organisationsrouten benötigen für Lesen und Schreiben eine gültige Authentifizierung. Direkte Leserechte bestehen bei exakt passender Mitgliedschaft, unit-resources-creator, client-resources-creator, unit-users-creator, client-users-creator oder der konfigurierten globalen Administratorrolle. Schreiben und Zurücksetzen erfordern exakt org.unit-users-creator, org.client-users-creator oder diese Administratorrolle. Ressourcenadministration und Mitgliedschaft allein erlauben keine Designänderung. Es gibt keine Vererbung von Elternorganisationen. Die bestehende Normalisierung der JWT-Gruppen bleibt unverändert.

Ungültige oder fehlende Authentifizierung ergibt HTTP 401, nicht erlaubte Organisationsrechte HTTP 403, fehlende oder unzugängliche Themenansichten HTTP 404. Fehler der Authentifizierungsabhängigkeit und des Stores ergeben HTTP 503 ohne interne Fehlerdetails. Der Fehlerbody verwendet die vorhandene Form error mit code.

## Gestaltung und Logo

Das Design enthält genau die Felder name, subtitle, font, tokens und logo. name hat von 1 bis 100 Zeichen nach Prüfung des nicht leeren Inhalts. subtitle hat von 0 bis 160 Zeichen. Äußere Leerzeichen werden entfernt. Winkelklammern und Steuerzeichen unter 32 werden abgewiesen. font ist system, humanist oder serif.

tokens enthält genau diese elf Farbwerte als Hexfarben mit sechs Stellen:

- primary
- primaryText
- surface
- background
- text
- mutedText
- border
- strongBorder
- accent
- softSurface
- insightSurface

Der Dienst prüft die Farbkontraste für Text, Diagramme, semantische Hinweise und getönte Flächen. Text erfordert mindestens 4,5, die Primärfarbe auf Diagrammflächen mindestens 3. Ungültige Werte werden vollständig abgewiesen, damit kein unbemerktes Ersatzdesign gespeichert wird. Die leere Unterzeile ist eine bewusst zugelassene Eingabe.

logo ist leer oder eine kanonische data:image/png;base64-Datenquelle. Pfade, externe URLs, SVG und andere Formate werden abgewiesen. Das PNG hat maximal 256 KiB dekodierte Dateigröße und maximal 1024 Pixel je Kante. Erlaubt sind ausschließlich 8 Bit RGB oder RGBA ohne Interlacing. Der Decoder akzeptiert IHDR, zusammenhängende IDAT-Chunks und abschließendes IEND. Zusätzliche Chunks, Trailer, fehlerhafte CRCs, unzulässige Header und nicht kanonisches Base64 werden abgewiesen.

Die zlib-Dekompression ist auf die aus Breite, Höhe und Kanälen errechnete Scanlinegröße begrenzt, höchstens 4195328 Bytes. Die komprimierten Bytes müssen vollständig genau einen zlib-Datenstrom bilden. Jede Zeile benötigt die exakte Pixelanzahl und einen PNG-Filterwert von 0 bis 4. So werden unvollständige Raster, ungültige Filter und Dekompressionsbomben zurückgewiesen. Das Frontend kann Logos über Canvas zu diesem engen PNG-Format normalisieren.

JSON-Requests haben dieselbe 1-MiB-Grenze, UTF-8-Prüfung und Content-Type-Prüfung wie Themenansichten. OPTIONS erlaubt ausschließlich konfigurierte exakte Ursprünge, die jeweiligen Methoden sowie Authorization und Content-Type. Alle Antworten verwenden no-store und nosniff.

## Dauerhaftigkeit und Sicherung

Der eigene Store organization-designs.db liegt im bestehenden geprüften Datenverzeichnis. Die Zusammensetzung prüft vor dem Öffnen den sicheren Speicherpfad. Organisationsnamen werden über SHA-256 auf interne Schlüssel abgebildet. Design und PNG bleiben zusammen im Datensatz. Der Store besitzt einen serialisierten Compare-and-swap-Pfad und bestätigt Änderungen erst nach erfolgreicher NeDB-Kompaktierung. Reset entfernt den Datensatz nicht, sondern speichert einen Tombstone mit neuer Revision.

Ein laufender Service besitzt das gesamte Datenverzeichnis innerhalb eines Prozesses exklusiv. Wie beim vorhandenen Store gibt es keinen prozessübergreifenden Dateilock. Ein zweiter schreibender Prozess bleibt außerhalb des Betriebsvertrags. Startup prüft alle gespeicherten Designs einschließlich PNG erneut und öffnet bei Fehlern keinen Listener. Shutdown wartet auf die gemeinsame Operationsqueue und schließt beide Stores.

Das vorhandene Offlinebackup und Restore sichern zusätzlich organization-designs.db mit Manifestgröße und SHA-256. Jeder enthaltene Datensatz wird streng geprüft, einschließlich Logos und Tombstones. Der Backupquellbestand wird dabei nicht verändert. Frühere Sicherungen ohne diese Datei bleiben wiederherstellbar und beginnen mit leerem Organisationsdesign. Die Manifestversion bleibt 2. Sicherungen mit Organisationsdesign benötigen den aktualisierten Restoreadapter, ein älterer Adapter weist das zusätzliche Manifestmitglied zurück. Ein vollständiges Verzeichnisbackup muss die neue Datei ebenfalls einschließen.
