# Test og versjonering

Bruk Node.js 24 eller nyere, Bash 5, moderne Ruby med Minitest og libyaml, Python 3, Git og jq. Kontroller arbeidsflyten fra produktets rot.

```sh
bash tests/test.sh
bash actions/automerge/selector/lockfile.test.sh
zizmor --offline --pedantic .github/workflows/ actions
node tests/compile.mjs
```

Den andre testen trenger npm og Corepack og henter offentlige pakker. De to siste bruker zizmor. Kompilering krever GitHub CLI med gh-aw. CI kontrollerer sjekksummen for kompilatoren og sikkerhetsverktøyet. Sju profilvarianter kompileres fra lokal importcache, skannes og kompileres på nytt uten filendringer. Den starter ingen Actions-jobb. Kompilatoren kan varsle om eksperimentell støtte for plugins. Kontroller genererte jobber og rettigheter ved oppgradering av gh-aw.

Velgeren og kontrollskriptene ligger i [actions/automerge/selector](../actions/automerge/selector/). [Agentworkflowen](../.github/workflows/shared/dependenator.md) og [valideringen](../.github/workflows/dependency-validation.yaml) bruker de samme installasjonsverktøyene. [Rapporten](../actions/dependency-validation-report/report.js) kjører i en separat jobb som bare leser resultater og PR-metadata. Ikke kjør PR-kode i denne jobben eller i automerge.

## CodeQL for produktet

[Test Dependenator](../.github/workflows/test.yaml) kjører CodeQL med `security-extended` for GitHub Actions, JavaScript/TypeScript, Python og Ruby. Kontrollen gjelder PR-er, merge-kø, push til main og verifiseringen før release. `Produktkontroll` krever at alle fire analyser består. [Rapportkontrollen](../tests/check_codeql.rb) avviser funn, manglende rapport og ufullstendig analyse. Se den aktuelle språkjobben for regel, fil og linje.

Hver jobb har lesetilgang til kode og kontrollerer rapporten på samme runner. GitHub [avviser separat opplasting av CodeQL-rapporter](https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/troubleshoot-sarif-uploads/default-setup-enabled) ved aktivt standardoppsett. Derfor overføres verken rapport eller database. Standardoppsettet oppdaterer Security-fanen separat. Kontroller hvilke språk som faktisk er analysert på siste main før du følger opp gamle varsler. En grønn produktkontroll lukker ingen varsler der.

## Før første publisering

1. Avklar synlighet og rettigheter til kildekoden. Gi eierteamet administrativ tilgang og bekreft at GitHub kjenner igjen [.github/CODEOWNERS](../.github/CODEOWNERS). Aktiver privat rapportering, secret scanning med push protection, dependency graph, sikkerhetsoppdateringer og CodeQL for JavaScript og Actions der funksjonene er tilgjengelige.
2. Beskytt `main` mot sletting og force-push. Krev PR, godkjenning fra kodeeier, ny godkjenning etter endringer og begge sjekkene `Produktkontroll` og `Kompiler profiler` fra GitHub Actions. Kontroller håndhevingen med en PR og uten bypass.
3. Aktiver [uforanderlige utgivelser](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases) før første tag. Opprett GitHub-miljøet `release`, begrens det til `main` og krev uavhengig godkjenning. Releasejobben har ingen egen privatnøkkel. Den kjører bare etter nye tester av samme commit og kontrollerer etter publisering at utgivelsen er uforanderlig og taggen peker riktig.
4. Prøv reell import fra et annet repo med full SHA. Kontroller at [valideringsverktøyene](../actions/validation-tools/action.yaml) lastes fra samme versjon som workflowen med `$/`. Bare bygg og separat skanning sjekker ut appen. Verifiser at en flyttet PR-gren avvises før prosjektkode kjøres.

## Før en versjon tas i bruk

- Gå gjennom endringer i rettigheter, action-pinner, tillatte filer og nettverk. Kontroller at alle interne referanser peker på riktig produkt. Produktet forutsetter navnet `navikt/dependenator`.
- Publiser en uforanderlig versjon fra kontrollert `main` med [Release](../.github/workflows/release.yaml). Kontroller at apper som skal bruke den kan lese både actions og delt workflow.
- Prøv en reell installasjon i et testrepo. Kjør på nytt med samme innstillinger og sjekk at ingen filer endres. Test en grønn patch, en major som ikke trenger endringer og en PR med en reell CI-feil. Verifiser at ny head gjør et tidligere resultat ubrukelig.
- Kontroller at én kommando bare behandler én PR, at en bruker uten skrivetilgang ikke starter en vurdering, og at duplikater ikke gir nye publiseringer ved ny kjøring av feilede jobber.
- Verifiser automerge først i lesemodus og deretter med en isolert app. Prøv en påkrevd sjekk som ikke rapporterer. GitHub må nekte merge. Kontroller at godkjenningen trekkes tilbake og at køen faktisk kjører full CI før ordinær bruk.
