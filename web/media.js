// WebRTC for room calls. One peer connection per person in the room (a mesh),
// which is why the ceiling is small: video for up to eight people in a room,
// audio only above that.
//
// Muting and turning the camera off stop the tracks and the senders, they do
// not just hide a tile. Walking out of the room closes every connection and
// releases the camera and microphone.
//
// Screen sharing puts the shared screen on the same video sender the camera
// uses, so starting and stopping a share never renegotiates the connection.

const AUDIO_CONSTRAINTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const VIDEO_CONSTRAINTS = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } };
const SCREEN_CONSTRAINTS = { video: { frameRate: { ideal: 15, max: 30 } }, audio: false };

export function createMediaManager({ send, onEvent = () => {} }) {
  let selfId = null;
  let iceServers = [];
  let limit = 8;
  let localStream = null;
  let audioTrack = null;
  let videoTrack = null;
  let roomId = null;
  let mode = null;
  let micOn = false;
  let cameraOn = false;
  let screenOn = false;
  let cameraBeforeScreen = false;
  let joinToken = 0;
  const peers = new Map();

  function emit(event) {
    onEvent(event);
  }

  function configure({ iceServers: servers, mediaLimit, id }) {
    if (Array.isArray(servers)) iceServers = servers;
    if (Number.isFinite(mediaLimit)) limit = mediaLimit;
    if (id) selfId = id;
  }

  // Keep one stream we own, so the local preview and the debug state always
  // reflect the tracks that are actually live.
  function replaceLocalTrack(kind, track) {
    if (!localStream) localStream = new MediaStream();
    for (const existing of localStream.getTracks()) {
      if (existing.kind !== kind) continue;
      localStream.removeTrack(existing);
      if (existing !== track && existing.readyState === 'live') existing.stop();
    }
    if (track) localStream.addTrack(track);
  }

  function stopLocalMedia() {
    for (const entry of peers.values()) {
      entry.audioSender?.replaceTrack(null);
      entry.videoSender?.replaceTrack(null);
    }
    for (const track of localStream?.getTracks() ?? []) track.stop();
    localStream = null;
    audioTrack = null;
    videoTrack = null;
    micOn = false;
    cameraOn = false;
    screenOn = false;
    cameraBeforeScreen = false;
  }

  function sendTracks() {
    send({ t: 'call:tracks', audio: micOn, video: cameraOn || screenOn, screen: screenOn });
    emit({ type: 'local', micOn, cameraOn, screenOn });
  }

  function closePeer(peerId) {
    const entry = peers.get(peerId);
    if (!entry) return;
    entry.pc.onicecandidate = null;
    entry.pc.ontrack = null;
    entry.pc.onconnectionstatechange = null;
    entry.pc.close();
    peers.delete(peerId);
    emit({ type: 'peer-removed', peerId });
  }

  // Map whatever local tracks we have onto this connection's transceivers.
  // Doing it this way (rather than addTrack before an offer) means the person
  // answering an offer also sends: their transceivers came from the offer, and
  // the direction is set before the answer is created.
  function attachLocalTracks(entry) {
    for (const transceiver of entry.pc.getTransceivers()) {
      const kind = transceiver.receiver?.track?.kind ?? transceiver.sender?.track?.kind;
      if (!kind) continue;
      const track = kind === 'audio' ? audioTrack : kind === 'video' ? videoTrack : null;
      if (transceiver.direction === 'stopped') continue;
      if (transceiver.direction !== 'sendrecv') {
        try {
          transceiver.direction = 'sendrecv';
        } catch {
          // A direction change is not always allowed mid-negotiation; the next
          // pass over the transceivers picks it up.
        }
      }
      transceiver.sender.replaceTrack(track ?? null).catch(() => {});
    }
  }

  function attachToAllPeers() {
    for (const entry of peers.values()) attachLocalTracks(entry);
  }

  function createPeer(peerId) {
    const existing = peers.get(peerId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers });
    // Transceivers are created up front so muting, unmuting and audio-only
    // rooms never need a renegotiation.
    const audioTransceiver = pc.addTransceiver('audio', { direction: 'sendrecv' });
    const videoTransceiver = pc.addTransceiver('video', { direction: 'sendrecv' });

    const entry = {
      id: peerId,
      pc,
      audioSender: audioTransceiver.sender,
      videoSender: videoTransceiver.sender,
      remoteStream: new MediaStream(),
      state: 'new',
    };
    peers.set(peerId, entry);

    attachLocalTracks(entry);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        send({ t: 'rtc:signal', to: peerId, signal: { candidate: event.candidate } });
      }
    };

    pc.ontrack = (event) => {
      entry.remoteStream.addTrack(event.track);
      emit({ type: 'track', peerId, stream: entry.remoteStream, track: event.track });
    };

    pc.onconnectionstatechange = () => {
      entry.state = pc.connectionState;
      emit({ type: 'state', peerId, state: pc.connectionState });
    };

    return entry;
  }

  async function makeOffer(peerId) {
    const entry = createPeer(peerId);
    const offer = await entry.pc.createOffer();
    await entry.pc.setLocalDescription(offer);
    send({ t: 'rtc:signal', to: peerId, signal: { description: entry.pc.localDescription } });
  }

  async function handleSignal({ from, signal }) {
    if (!from || !signal) return;
    const entry = createPeer(from);
    try {
      if (signal.description) {
        const description = signal.description;
        if (description.type === 'offer') {
          await entry.pc.setRemoteDescription(description);
          // The offer's transceivers are ours to send on too.
          attachLocalTracks(entry);
          const answer = await entry.pc.createAnswer();
          await entry.pc.setLocalDescription(answer);
          send({ t: 'rtc:signal', to: from, signal: { description: entry.pc.localDescription } });
        } else if (description.type === 'answer') {
          await entry.pc.setRemoteDescription(description);
        }
      } else if (signal.candidate) {
        await entry.pc.addIceCandidate(signal.candidate);
      }
    } catch (error) {
      emit({ type: 'error', message: `Could not connect to a peer: ${error.message}` });
    }
  }

  // The server is the authority on who is in the call and in which mode.
  async function handleCallState(message) {
    if (!roomId || message.roomId !== roomId) return;
    mode = message.mode;

    if (mode === 'audio' && (cameraOn || screenOn)) {
      if (screenOn) await setScreen(false, { restoreCamera: false });
      if (cameraOn) await setCamera(false);
      emit({ type: 'note', message: 'More than eight people in the room, so everyone is audio only.' });
    }

    const roster = (message.peers ?? []).filter((peer) => peer.id !== selfId);
    const rosterIds = new Set(roster.map((peer) => peer.id));
    for (const peerId of [...peers.keys()]) {
      if (!rosterIds.has(peerId)) closePeer(peerId);
    }

    for (const peer of roster) {
      const entry = createPeer(peer.id);
      const shouldOffer = selfId && selfId < peer.id && entry.pc.signalingState === 'stable' && !entry.offered;
      if (shouldOffer) {
        entry.offered = true;
        await makeOffer(peer.id);
      }
    }
    emit({ type: 'roster', peers: roster, mode });
  }

  async function acquire({ withVideo }) {
    const constraints = {
      audio: AUDIO_CONSTRAINTS,
      video: withVideo ? VIDEO_CONSTRAINTS : false,
    };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    return stream;
  }

  async function join({ roomId: targetRoom, withVideo }) {
    const token = (joinToken += 1);
    const stream = await acquire({ withVideo });
    if (token !== joinToken) {
      // A newer join or a leave happened while the browser was asking.
      for (const track of stream.getTracks()) track.stop();
      return null;
    }
    roomId = targetRoom;
    localStream = new MediaStream();
    audioTrack = stream.getAudioTracks()[0] ?? null;
    videoTrack = stream.getVideoTracks()[0] ?? null;
    if (audioTrack) localStream.addTrack(audioTrack);
    if (videoTrack) localStream.addTrack(videoTrack);
    micOn = Boolean(audioTrack);
    cameraOn = Boolean(videoTrack);
    mode = withVideo ? 'video' : 'audio';

    attachToAllPeers();

    send({ t: 'call:join', mode: withVideo ? 'video' : 'audio' });
    sendTracks();
    emit({ type: 'joined', roomId, stream });
    return stream;
  }

  async function setMic(on) {
    if (!roomId) return;
    if (on) {
      if (!audioTrack || audioTrack.readyState !== 'live') {
        try {
          const stream = await acquire({ withVideo: false });
          audioTrack = stream.getAudioTracks()[0] ?? null;
          replaceLocalTrack('audio', audioTrack);
        } catch (error) {
          emit({ type: 'error', message: 'The microphone is not available.' });
          return;
        }
      }
      attachToAllPeers();
      micOn = true;
    } else {
      audioTrack?.stop();
      replaceLocalTrack('audio', null);
      audioTrack = null;
      micOn = false;
      attachToAllPeers();
    }
    sendTracks();
  }

  async function setCamera(on) {
    if (!roomId) return;
    // The camera and a shared screen use the same sender: turning the camera
    // on ends the share.
    if (screenOn) await setScreen(false, { restoreCamera: false, notify: false });
    const allowed = on && mode !== 'audio';
    if (allowed) {
      if (!videoTrack || videoTrack.readyState !== 'live') {
        try {
          const stream = await acquire({ withVideo: true });
          videoTrack = stream.getVideoTracks()[0] ?? null;
          replaceLocalTrack('video', videoTrack);
        } catch (error) {
          emit({ type: 'error', message: 'The camera is not available.' });
          return;
        }
      }
      attachToAllPeers();
      cameraOn = true;
    } else {
      videoTrack?.stop();
      replaceLocalTrack('video', null);
      videoTrack = null;
      cameraOn = false;
      attachToAllPeers();
    }
    sendTracks();
  }

  function canShareScreen() {
    return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
  }

  async function setScreen(on, { restoreCamera = true, notify = true } = {}) {
    if (!roomId) return;
    if (on) {
      if (screenOn) return;
      if (mode === 'audio') {
        emit({ type: 'error', message: 'Screen sharing needs a video call, so it is off in rooms of more than eight.' });
        return;
      }
      if (!canShareScreen()) {
        emit({ type: 'error', message: 'This browser cannot share a screen.' });
        return;
      }
      const token = joinToken;
      let stream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia(SCREEN_CONSTRAINTS);
      } catch (error) {
        // Closing the picker is a choice, not an error worth a toast.
        if (error?.name !== 'NotAllowedError' && error?.name !== 'AbortError') {
          emit({ type: 'error', message: 'Could not share the screen.' });
        }
        return;
      }
      const track = stream.getVideoTracks()[0] ?? null;
      if (!track || token !== joinToken || !roomId) {
        for (const extra of stream.getTracks()) extra.stop();
        return;
      }
      if ('contentHint' in track) track.contentHint = 'detail';
      // The browser's own "Stop sharing" bar ends the track; follow it.
      track.addEventListener('ended', () => {
        if (screenOn && videoTrack === track) setScreen(false);
      });
      cameraBeforeScreen = cameraOn;
      replaceLocalTrack('video', track);
      videoTrack = track;
      cameraOn = false;
      screenOn = true;
      attachToAllPeers();
      sendTracks();
      return;
    }

    if (!screenOn) return;
    screenOn = false;
    videoTrack?.stop();
    replaceLocalTrack('video', null);
    videoTrack = null;
    attachToAllPeers();
    const backToCamera = restoreCamera && cameraBeforeScreen && mode !== 'audio';
    cameraBeforeScreen = false;
    if (backToCamera) {
      await setCamera(true);
      return;
    }
    if (notify) sendTracks();
  }

  function leave({ notify = true } = {}) {
    joinToken += 1;
    for (const peerId of [...peers.keys()]) closePeer(peerId);
    stopLocalMedia();
    if (roomId && notify) send({ t: 'call:leave' });
    const previousRoom = roomId;
    roomId = null;
    mode = null;
    emit({ type: 'left', roomId: previousRoom });
  }

  function remoteStreamFor(peerId) {
    return peers.get(peerId)?.remoteStream ?? null;
  }

  // Byte counters straight from the peer connections. Used by the end-to-end
  // check to prove that muting and camera-off stop media rather than hiding it.
  async function stats() {
    const result = [];
    for (const entry of peers.values()) {
      const report = await entry.pc.getStats();
      const totals = { inboundAudioBytes: 0, inboundVideoBytes: 0, outboundAudioBytes: 0, outboundVideoBytes: 0 };
      report.forEach((item) => {
        if (item.type === 'inbound-rtp' && item.kind === 'audio') totals.inboundAudioBytes += item.bytesReceived ?? 0;
        if (item.type === 'inbound-rtp' && item.kind === 'video') totals.inboundVideoBytes += item.bytesReceived ?? 0;
        if (item.type === 'outbound-rtp' && item.kind === 'audio') totals.outboundAudioBytes += item.bytesSent ?? 0;
        if (item.type === 'outbound-rtp' && item.kind === 'video') totals.outboundVideoBytes += item.bytesSent ?? 0;
      });
      result.push({ id: entry.id, ...totals });
    }
    return result;
  }

  function debug() {
    return {
      roomId,
      mode,
      micOn,
      cameraOn,
      screenOn,
      limit,
      selfId,
      localTracks: (localStream?.getTracks() ?? []).map((track) => ({
        kind: track.kind,
        readyState: track.readyState,
        enabled: track.enabled,
      })),
      peers: [...peers.values()].map((entry) => ({
        id: entry.id,
        connectionState: entry.pc.connectionState,
        signalingState: entry.pc.signalingState,
        audioSenderTrack: entry.audioSender.track ? entry.audioSender.track.readyState : null,
        videoSenderTrack: entry.videoSender.track ? entry.videoSender.track.readyState : null,
        remoteTracks: entry.remoteStream.getTracks().map((track) => ({
          kind: track.kind,
          muted: track.muted,
          readyState: track.readyState,
        })),
      })),
    };
  }

  return {
    configure,
    join,
    leave,
    setMic,
    setCamera,
    setScreen,
    canShareScreen,
    handleCallState,
    handleSignal,
    remoteStreamFor,
    stats,
    debug,
    get state() {
      return { roomId, mode, micOn, cameraOn, screenOn, limit };
    },
    get localStream() {
      return localStream;
    },
  };
}
