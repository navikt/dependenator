import { config } from './config.mjs'
import { server } from './http.mjs'

const app = server(config())
app.listen(8080, '0.0.0.0')
process.once('SIGTERM', () => app.close())
