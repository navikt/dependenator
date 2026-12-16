# Sikkerhet

Meld en mulig sårbarhet [privat til vedlikeholderne](https://github.com/navikt/dependenator/security/advisories/new) i tråd med [Navs retningslinjer](https://github.com/navikt/.github/blob/main/SECURITY.md). Oppgi berørt versjon, commit og hvilken jobb det gjelder. Bruk syntetiske data. Hold tokens, personopplysninger, logger og detaljer om sårbarheter utenfor offentlige saker.

## Ved mistanke om feilaktig godkjenning eller tilgang

1. Stans berørte workflows i apprepoet, også planlagte kjøringer. Avbryt aktive jobber og kontroller åpne PR-er, godkjenninger, native auto-merge og merge-køen. Fjern berørte oppføringer og godkjenninger.
2. Følg teamets hendelsesrutine med en gang ved mulig eksponering. Ta vare på kjørings-ID, commit, tidspunkt og nødvendige tilgangslogger i godkjent kanal. Begrens tilgangen til berørte logger og artefakter.
3. Ved mulig eksponert appnøkkel må eier sperre berørte installasjoner, tilbakekalle tokens og rotere nøkkelen. Gjennomgå alle repoer appen har tilgang til. Å slette en hemmelighet i ett miljø er utilstrekkelig.
4. Finn alle kallere av den berørte versjonen. Kontroller også de kompilerte workflowene og allerede mergede endringer. Rull tilbake til en gjennomgått versjon eller fjern installasjonen. Verifiser i lesemodus før gjenåpning.

Produkteier følger opp felles kode og berørte versjoner. Hvert konsumentteam eier rettigheter, nøkler, CI og utrulling i sitt repo. Se [tillitsgrenser og kontroller](docs/sikkerhet.md).
