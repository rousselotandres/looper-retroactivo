# Looper retroactivo

Prototipo (Fase 0/1) de un looper que graba siempre y arma loops de lo que ya tocaste: "repetí eso", "la anterior", "últimos 4 compases". Web app sin servidor: todo el audio queda en el celular.

- `app.js`: buffer circular, detección de frases y tempo, corte a compás con fundido, voz, pedal Spark Control X (Bluetooth).
- `worklet.js`: captura de audio.
