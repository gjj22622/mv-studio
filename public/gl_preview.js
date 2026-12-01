// WebGL2 即時調色與縮放預覽引擎（與後端 src/color.ts 17³ .cube 3D LUT 共用完全一致數學公式）

(function () {
  const VERT_SRC = `#version 300 es
  in vec2 aPos;
  out vec2 vUv;
  void main() {
    vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
    gl_Position = vec4(aPos, 0.0, 1.0);
  }`;

  const FRAG_SRC = `#version 300 es
  precision highp float;
  in vec2 vUv;
  out vec4 outColor;

  uniform sampler2D uTex;
  uniform int uIsBlack;
  uniform float uZoom;
  uniform vec2 uSrcAspect; // srcW/srcH, dstW/dstH
  uniform float uOpacity;

  // Look preset uniforms
  uniform int uHasLook;
  uniform float uLookInt;
  uniform float uLExp, uLCon, uLSat, uLTemp, uLTint, uLFade;
  uniform vec3 uLSh, uLMid, uLHi, uLLift;

  // User grade uniforms
  uniform int uGradeOff;
  uniform float uExp, uCon, uSat, uTemp, uTint;
  uniform vec3 uSh, uMid, uHi;

  vec3 applyRecipe(vec3 c, float exposure, float contrast, float saturation, float temperature, float tint,
                   vec3 shadows, vec3 midtones, vec3 highlights, vec3 lift, float fade) {
    float gain = pow(2.0, exposure);
    c *= gain;
    float t = (temperature / 50.0) * 0.12;
    float ti = (tint / 50.0) * 0.10;
    c.r += t;
    c.b -= t;
    c.g -= ti;

    float l = clamp(dot(c, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    float sh = 1.0 - l;
    float mid = 4.0 * l * (1.0 - l);
    c += shadows * sh + midtones * mid + highlights * l + lift;

    float k = 1.0 + (contrast / 50.0) * 0.6;
    c = (c - 0.5) * k + 0.5;
    if (fade != 0.0) {
      c = c * (1.0 - fade) + vec3(fade);
    }
    float l2 = dot(c, vec3(0.2126, 0.7152, 0.0722));
    float s = 1.0 + saturation / 100.0;
    return clamp(vec3(l2) + (c - vec3(l2)) * s, 0.0, 1.0);
  }

  void main() {
    if (uIsBlack == 1) {
      outColor = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }

    // Center-crop cover + subtle zoom
    float srcR = max(0.01, uSrcAspect.x);
    float dstR = max(0.01, uSrcAspect.y);
    vec2 uv = vUv - 0.5;
    if (srcR > dstR) {
      uv.x *= dstR / srcR;
    } else {
      uv.y *= srcR / dstR;
    }
    uv /= max(1.0, uZoom);
    uv += 0.5;

    vec3 col = texture(uTex, clamp(uv, 0.0, 1.0)).rgb;

    if (uGradeOff == 0) {
      if (uHasLook == 1) {
        vec3 graded = applyRecipe(col, uLExp, uLCon, uLSat, uLTemp, uLTint, uLSh, uLMid, uLHi, uLLift, uLFade);
        col = mix(col, graded, clamp(uLookInt, 0.0, 1.0));
      }
      col = applyRecipe(col, uExp, uCon, uSat, uTemp, uTint, uSh, uMid, uHi, vec3(0.0), 0.0);
    }

    col *= clamp(uOpacity, 0.0, 1.0);
    outColor = vec4(col, 1.0);
  }`;

  function wheelOffset(w) {
    if (!w) return [0, 0, 0];
    const m = Math.min(1, Math.hypot(w.x || 0, w.y || 0)) * 0.22;
    if (m < 1e-6) return [0, 0, 0];
    const a = Math.atan2(w.y || 0, w.x || 0);
    const third = (2 * Math.PI) / 3;
    return [Math.cos(a) * m, Math.cos(a - third) * m, Math.cos(a + third) * m];
  }

  class GLPreviewRenderer {
    constructor(canvas) {
      this.canvas = canvas;
      this.gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true });
      this.ctx2d = this.gl ? null : canvas.getContext('2d');
      this.ready = false;
      if (this.gl) this.initGL();
    }

    initGL() {
      const gl = this.gl;
      const compile = (type, src) => {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
          console.error('[GLPreview] Shader error:', gl.getShaderInfoLog(sh));
          return null;
        }
        return sh;
      };
      const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
      const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
      if (!vs || !fs) return;
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        console.error('[GLPreview] Link error:', gl.getProgramInfoLog(prog));
        return;
      }
      this.prog = prog;
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'aPos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      this.tex = tex;

      const u = (name) => gl.getUniformLocation(prog, name);
      this.u = {
        isBlack: u('uIsBlack'),
        zoom: u('uZoom'),
        srcAspect: u('uSrcAspect'),
        opacity: u('uOpacity'),
        hasLook: u('uHasLook'),
        lookInt: u('uLookInt'),
        lExp: u('uLExp'), lCon: u('uLCon'), lSat: u('uLSat'), lTemp: u('uLTemp'), lTint: u('uLTint'), lFade: u('uLFade'),
        lSh: u('uLSh'), lMid: u('uLMid'), lHi: u('uLHi'), lLift: u('uLLift'),
        gradeOff: u('uGradeOff'),
        exp: u('uExp'), con: u('uCon'), sat: u('uSat'), temp: u('uTemp'), tint: u('uTint'),
        sh: u('uSh'), mid: u('uMid'), hi: u('uHi'),
      };
      this.ready = true;
    }

    resize(w, h) {
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
    }

    renderBlack() {
      if (this.ready) {
        const gl = this.gl;
        gl.viewport(0, 0, this.canvas.width, this.canvas.height);
        gl.useProgram(this.prog);
        gl.uniform1i(this.u.isBlack, 1);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } else if (this.ctx2d) {
        this.ctx2d.fillStyle = '#000';
        this.ctx2d.fillRect(0, 0, this.canvas.width, this.canvas.height);
      }
    }

    renderFrame(sourceEl, srcW, srcH, grade, zoom, opacity) {
      if (!sourceEl || !srcW || !srcH) {
        this.renderBlack();
        return;
      }
      if (!this.ready) {
        if (this.ctx2d) {
          this.ctx2d.fillStyle = '#000';
          this.ctx2d.fillRect(0, 0, this.canvas.width, this.canvas.height);
          this.ctx2d.globalAlpha = opacity;
          this.ctx2d.drawImage(sourceEl, 0, 0, this.canvas.width, this.canvas.height);
          this.ctx2d.globalAlpha = 1;
        }
        return;
      }

      const gl = this.gl;
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.useProgram(this.prog);
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceEl);
      } catch {
        return;
      }

      const g = grade || {};
      const looks = window.__MV_LOOKS__ || {};
      const look = looks[g.look];
      const hasLook = look && look.id !== 'none' ? 1 : 0;

      gl.uniform1i(this.u.isBlack, 0);
      gl.uniform1f(this.u.zoom, zoom || 1.0);
      gl.uniform2f(this.u.srcAspect, srcW / srcH, this.canvas.width / Math.max(1, this.canvas.height));
      gl.uniform1f(this.u.opacity, opacity);

      gl.uniform1i(this.u.gradeOff, g.off ? 1 : 0);
      gl.uniform1i(this.u.hasLook, hasLook);
      gl.uniform1f(this.u.lookInt, g.lookIntensity ?? 1.0);

      if (hasLook) {
        gl.uniform1f(this.u.lExp, look.exposure);
        gl.uniform1f(this.u.lCon, look.contrast);
        gl.uniform1f(this.u.lSat, look.saturation);
        gl.uniform1f(this.u.lTemp, look.temperature);
        gl.uniform1f(this.u.lTint, look.tint);
        gl.uniform1f(this.u.lFade, look.fade);
        gl.uniform3fv(this.u.lSh, look.shadows);
        gl.uniform3fv(this.u.lMid, look.midtones);
        gl.uniform3fv(this.u.lHi, look.highlights);
        gl.uniform3fv(this.u.lLift, look.lift);
      }

      gl.uniform1f(this.u.exp, g.exposure || 0);
      gl.uniform1f(this.u.con, g.contrast || 0);
      gl.uniform1f(this.u.sat, g.saturation || 0);
      gl.uniform1f(this.u.temp, g.temperature || 0);
      gl.uniform1f(this.u.tint, g.tint || 0);
      gl.uniform3fv(this.u.sh, wheelOffset(g.shadows));
      gl.uniform3fv(this.u.mid, wheelOffset(g.midtones));
      gl.uniform3fv(this.u.hi, wheelOffset(g.highlights));

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }

  window.GLPreviewRenderer = GLPreviewRenderer;
})();
