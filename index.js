import 'dotenv/config'
import express from 'express'
import qrcode from 'qrcode'
import fs from 'fs'
import path from 'path'
import PDFDocument from 'pdfkit'
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import pkg from 'whatsapp-web.js'

const { Client, LocalAuth, MessageMedia } = pkg

const app = express()
const PORT = process.env.PORT || 3000

let latestQR = null
let botReady = false

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY
})

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
})

const TMP_DIR = './tmp'
if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR)

const client = new Client({
  authStrategy: new LocalAuth({
    dataPath: './.wwebjs_auth'
  }),
  puppeteer: {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu'
    ]
  }
})

client.on('qr', async (qr) => {
  latestQR = qr
  botReady = false
  console.log('QR generado. Abre /qr para escanear.')
})

client.on('ready', () => {
  botReady = true
  latestQR = null
  console.log('Geo Zeta conectado a WhatsApp.')
})

client.on('auth_failure', (msg) => {
  console.error('Error de autenticación:', msg)
})

client.on('disconnected', (reason) => {
  botReady = false
  console.log('WhatsApp desconectado:', reason)
})

function cleanPrompt(text, command) {
  return text.replace(command, '').trim()
}

function helpText() {
  return `🤖 *Geo Zeta Bot*

Comandos disponibles:

*ayuda*
Muestra esta lista.

*pdf:* tema
Ejemplo: pdf: resumen sobre topografía

*imagen:* descripción
Ejemplo: imagen: una mina a cielo abierto

*audio:* texto
Ejemplo: audio: explica qué es el azimut

También puedes enviar una foto y te ayudo a leerla o explicarla.`
}

async function askClaudeText(prompt) {
  if (!process.env.ANTHROPIC_API_KEY) {
    return 'Falta configurar ANTHROPIC_API_KEY en Railway.'
  }

  const response = await anthropic.messages.create({
    model: process.env.CLAUDE_MODEL || 'claude-3-5-sonnet-latest',
    max_tokens: 900,
    messages: [
      {
        role: 'user',
        content: `Responde en español, claro y directo como Geo Zeta, asistente académico de topografía, minería, geología y tareas.\n\nPregunta:\n${prompt}`
      }
    ]
  })

  return response.content?.[0]?.text || 'No pude generar respuesta.'
}

async function askClaudeImage(base64, mimeType, userText) {
  if (!process.env.ANTHROPIC_API_KEY) {
    return 'Falta configurar ANTHROPIC_API_KEY en Railway.'
  }

  const response = await anthropic.messages.create({
    model: process.env.CLAUDE_MODEL || 'claude-3-5-sonnet-latest',
    max_tokens: 900,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: mimeType,
              data: base64
            }
          },
          {
            type: 'text',
            text: userText || 'Lee esta imagen y explícame qué dice en español claro y directo.'
          }
        ]
      }
    ]
  })

  return response.content?.[0]?.text || 'No pude leer la imagen.'
}

async function createPDF(text) {
  const filePath = path.join(TMP_DIR, `geo-zeta-${Date.now()}.pdf`)

  const doc = new PDFDocument({
    size: 'A4',
    margin: 50
  })

  doc.pipe(fs.createWriteStream(filePath))

  doc.fontSize(18).text('Geo Zeta', { align: 'center' })
  doc.moveDown()
  doc.fontSize(14).text('Respuesta generada por IA', { align: 'center' })
  doc.moveDown(2)

  doc.fontSize(12).text(text, {
    align: 'left',
    lineGap: 5
  })

  doc.end()

  await new Promise((resolve) => {
    doc.on('end', resolve)
    setTimeout(resolve, 1000)
  })

  return filePath
}

async function createImage(prompt) {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('Falta configurar OPENAI_API_KEY en Railway.')
  }

  const result = await openai.images.generate({
    model: process.env.OPENAI_IMAGE_MODEL || 'gpt-image-1',
    prompt,
    size: process.env.IMAGE_SIZE || '1024x1024'
  })

  const item = result.data?.[0]
  if (!item) throw new Error('OpenAI no devolvió imagen.')

  const filePath = path.join(TMP_DIR, `imagen-${Date.now()}.png`)

  if (item.b64_json) {
    fs.writeFileSync(filePath, Buffer.from(item.b64_json, 'base64'))
    return filePath
  }

  if (item.url) {
    const response = await fetch(item.url)
    const buffer = Buffer.from(await response.arrayBuffer())
    fs.writeFileSync(filePath, buffer)
    return filePath
  }

  throw new Error('No se pudo obtener la imagen.')
}

async function createAudio(text) {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('Falta configurar OPENAI_API_KEY en Railway.')
  }

  const filePath = path.join(TMP_DIR, `audio-${Date.now()}.mp3`)

  const audio = await openai.audio.speech.create({
    model: process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts',
    voice: process.env.TTS_VOICE || 'alloy',
    input: text
  })

  const buffer = Buffer.from(await audio.arrayBuffer())
  fs.writeFileSync(filePath, buffer)

  return filePath
}

client.on('message', async (msg) => {
  try {
    const text = (msg.body || '').trim()

    if (text.toLowerCase() === 'ayuda') {
      await msg.reply(helpText())
      return
    }

    if (msg.hasMedia) {
      const media = await msg.downloadMedia()

      if (media && media.mimetype && media.mimetype.startsWith('image/')) {
        await msg.reply('Estoy leyendo la imagen...')
        const answer = await askClaudeImage(media.data, media.mimetype, text)
        await msg.reply(answer)
        return
      }

      await msg.reply('Recibí un archivo, pero por ahora leo principalmente imágenes.')
      return
    }

    if (text.toLowerCase().startsWith('pdf:')) {
      const topic = cleanPrompt(text, 'pdf:')
      if (!topic) {
        await msg.reply('Escribe así: pdf: resumen sobre topografía')
        return
      }

      await msg.reply('Estoy creando el PDF...')
      const content = await askClaudeText(`Haz un documento ordenado sobre: ${topic}`)
      const pdfPath = await createPDF(content)
      const media = MessageMedia.fromFilePath(pdfPath)
      await client.sendMessage(msg.from, media, {
        caption: 'Aquí está tu PDF generado por Geo Zeta.'
      })
      return
    }

    if (text.toLowerCase().startsWith('imagen:')) {
      const prompt = cleanPrompt(text, 'imagen:')
      if (!prompt) {
        await msg.reply('Escribe así: imagen: una mina a cielo abierto')
        return
      }

      await msg.reply('Estoy creando la imagen...')
      const imagePath = await createImage(prompt)
      const media = MessageMedia.fromFilePath(imagePath)
      await client.sendMessage(msg.from, media, {
        caption: 'Imagen generada por Geo Zeta.'
      })
      return
    }

    if (text.toLowerCase().startsWith('audio:')) {
      const audioText = cleanPrompt(text, 'audio:')
      if (!audioText) {
        await msg.reply('Escribe así: audio: explica qué es el azimut')
        return
      }

      await msg.reply('Estoy creando el audio...')
      const audioPath = await createAudio(audioText)
      const media = MessageMedia.fromFilePath(audioPath)
      await client.sendMessage(msg.from, media, {
        sendAudioAsVoice: true
      })
      return
    }

    if (!text) return

    const answer = await askClaudeText(text)
    await msg.reply(answer)
  } catch (error) {
    console.error('Error:', error)
    await msg.reply(`Ocurrió un error: ${error.message}`)
  }
})

app.get('/', (req, res) => {
  res.send(`
    <h1>Geo Zeta WhatsApp Bot</h1>
    <p>Estado: ${botReady ? 'Conectado a WhatsApp' : 'Esperando QR o conexión'}</p>
    <p>Abre <a href="/qr">/qr</a> para escanear el QR.</p>
  `)
})

app.get('/qr', async (req, res) => {
  if (botReady) {
    res.send('<h2>Geo Zeta ya está conectado a WhatsApp.</h2>')
    return
  }

  if (!latestQR) {
    res.send('<h2>QR aún no disponible. Espera unos segundos y actualiza.</h2>')
    return
  }

  const qrImage = await qrcode.toDataURL(latestQR)

  res.send(`
    <h2>Escanea este QR con WhatsApp</h2>
    <img src="${qrImage}" style="width:300px;height:300px;" />
    <p>WhatsApp → Dispositivos vinculados → Vincular dispositivo</p>
  `)
})

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    whatsappReady: botReady
  })
})

app.listen(PORT, () => {
  console.log(`Servidor activo en puerto ${PORT}`)
})

client.initialize()
