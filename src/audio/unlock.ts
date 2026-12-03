/**
 * iOS output-pipeline unlock (Safari and WKWebView/WeChat alike).
 *
 * iOS starts rendering the audio output pipeline only once a real
 * AudioBufferSourceNode has been *started*. Graphs driven solely by an
 * AudioWorkletNode — scratch and comb here — are hit by this long-standing
 * WebKit quirk and can stay silent on iOS even with a running context,
 * because nothing in the graph is a buffer source. The ambient audio session
 * also needs this kick right after a resume.
 *
 * `kickStart` plays a one-quantum blip of pure digital silence, so it is
 * inaudible on every platform and cheap enough to run on every resume and
 * every worklet-node creation. It must run inside a user gesture, like the
 * resume it follows (AGENTS: never autoplay).
 */
export function kickStart(context: AudioContext): void {
  if (context.state !== 'running') {
    return;
  }
  const blip = context.createBufferSource();
  blip.buffer = context.createBuffer(1, 128, context.sampleRate);
  blip.connect(context.destination);
  blip.start(0, 0, 128 / context.sampleRate);
}
