/**
 * Read dimensions and capture a small poster without retaining an object URL.
 * Metadata is enough to keep the video; the poster is best effort, because
 * Safari on iOS may never load frames for a video nobody has played (Low
 * Power Mode), and waiting for one would discard a finished generation.
 */
export function videoMetadata(blob: Blob): Promise<{
  data: string;
  width: number;
  height: number;
  duration: number;
}> {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(blob);
    let size: { width: number; height: number; duration: number } | null = null;
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onloadeddata = null;
      video.onerror = null;
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
    };
    const fail = () => {
      cleanup();
      reject(new Error("The generated video could not be decoded"));
    };
    const finish = (data: string) => {
      if (!size) return;
      const result = { data, ...size };
      cleanup();
      resolve(result);
    };
    const capture = () => {
      if (!size) return;
      let data = "";
      try {
        const canvas = document.createElement("canvas");
        const scale = Math.min(1, 512 / Math.max(size.width, size.height));
        canvas.width = Math.max(1, Math.round(size.width * scale));
        canvas.height = Math.max(1, Math.round(size.height * scale));
        const context = canvas.getContext("2d");
        if (context) {
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          data = canvas.toDataURL("image/jpeg", 0.8);
        }
      } catch {
        // Playback and saving still work when the browser cannot capture a poster.
      }
      finish(data);
    };
    timer = setTimeout(fail, 30_000);
    video.onloadedmetadata = () => {
      const { videoWidth: width, videoHeight: height, duration } = video;
      if (!width || !height || !Number.isFinite(duration)) return fail();
      size = { width, height, duration };
      clearTimeout(timer);
      // A local blob's first frame arrives at once when the browser loads it at all.
      timer = setTimeout(() => finish(""), 5_000);
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) capture();
    };
    video.onloadeddata = capture;
    video.onerror = () => (size ? finish("") : fail());
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = url;
  });
}
