/* Cinematic 3D hero + motion layer. Progressive enhancement only:
   login works instantly; Three.js lazy-loads after idle and is skipped
   on low-end / reduced-motion / no-WebGL devices. */
(function () {
  "use strict";
  var reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---- scroll reveals (assemble-in) + tilt buttons, for dynamic DOM ---- */
  var io = ("IntersectionObserver" in window && !reduced)
    ? new IntersectionObserver(function (es) {
        es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } });
      }, { threshold: 0.08 })
    : null;
  function enhance(root) {
    root.querySelectorAll(".card:not(.reveal)").forEach(function (c) {
      if (io) { c.classList.add("reveal"); io.observe(c); }
    });
    if (reduced || !matchMedia("(pointer:fine)").matches) return;
    root.querySelectorAll("button:not([data-tilt])").forEach(function (b) {
      b.dataset.tilt = "1";
      b.addEventListener("pointermove", function (e) {
        var r = b.getBoundingClientRect();
        var x = (e.clientX - r.left) / r.width - .5, y = (e.clientY - r.top) / r.height - .5;
        b.style.transform = "perspective(500px) rotateX(" + (-y * 10) + "deg) rotateY(" + (x * 12) + "deg) translateY(-2px)";
      });
      b.addEventListener("pointerleave", function () { b.style.transform = ""; });
    });
  }
  enhance(document);
  new MutationObserver(function () { enhance(document); })
    .observe(document.getElementById("app"), { childList: true, subtree: true });

  /* ---- 3D scene ---- */
  var canvas = document.getElementById("hero3d");
  if (!canvas || reduced) return;
  var lowEnd = (navigator.hardwareConcurrency || 4) <= 2 || (navigator.deviceMemory || 4) <= 2;
  function webglOk() {
    try { return !!document.createElement("canvas").getContext("webgl"); } catch (e) { return false; }
  }
  if (!webglOk()) return;

  function start() {
    var s = document.createElement("script");
    s.src = "https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js";
    s.onload = scene;
    s.onerror = function () { /* CSS gradient fallback stays */ };
    document.head.appendChild(s);
  }
  if ("requestIdleCallback" in window) requestIdleCallback(start, { timeout: 2500 });
  else setTimeout(start, 600);

  function scene() {
    var THREE = window.THREE; if (!THREE) return;
    var renderer = new THREE.WebGLRenderer({ canvas: canvas, alpha: true, antialias: !lowEnd });
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.5));
    var sc = new THREE.Scene();
    sc.fog = new THREE.FogExp2(0x04120a, 0.055);
    var cam = new THREE.PerspectiveCamera(46, 1, .1, 100); cam.position.set(0, .4, 9);

    sc.add(new THREE.AmbientLight(0x8fb8a2, .55));
    var key = new THREE.PointLight(0x7dffb0, 2.2, 30); key.position.set(5, 4, 6); sc.add(key);
    var rim = new THREE.PointLight(0xff8a80, 1.1, 30); rim.position.set(-6, -2, 4); sc.add(rim);
    var fill = new THREE.DirectionalLight(0xcfd8de, .7); fill.position.set(-3, 6, 5); sc.add(fill);

    var group = new THREE.Group(); sc.add(group);
    /* glossy core: shield-like icosahedron, green metallic */
    var core = new THREE.Mesh(
      new THREE.IcosahedronGeometry(1.55, 1),
      new THREE.MeshStandardMaterial({ color: 0x0e8a4c, metalness: .85, roughness: .22, flatShading: true }));
    group.add(core);
    var wire = new THREE.Mesh(
      new THREE.IcosahedronGeometry(1.72, 1),
      new THREE.MeshBasicMaterial({ color: 0x7dffb0, wireframe: true, transparent: true, opacity: .28 }));
    group.add(wire);
    /* location-pin tip */
    var tip = new THREE.Mesh(
      new THREE.ConeGeometry(.62, 1.5, 32),
      new THREE.MeshStandardMaterial({ color: 0x9aa7b1, metalness: .9, roughness: .3 }));
    tip.position.y = -2.05; tip.rotation.x = Math.PI; group.add(tip);
    /* radial-orbit rings */
    var rings = [];
    [[2.6, 0x17c964, .5], [3.15, 0x9aa7b1, .35], [3.7, 0x17c964, .22]].forEach(function (r, i) {
      var ring = new THREE.Mesh(
        new THREE.TorusGeometry(r[0], .022, 10, 140),
        new THREE.MeshBasicMaterial({ color: r[1], transparent: true, opacity: r[2] }));
      ring.rotation.x = Math.PI / 2.4 + i * .35; ring.rotation.y = i * .7;
      group.add(ring); rings.push(ring);
    });
    /* light-red orb on orbit */
    var orb = new THREE.Mesh(
      new THREE.SphereGeometry(.24, 24, 24),
      new THREE.MeshStandardMaterial({ color: 0xff8a80, emissive: 0xff5252, emissiveIntensity: .85, roughness: .3 }));
    group.add(orb);
    var orb2 = new THREE.Mesh(
      new THREE.SphereGeometry(.13, 20, 20),
      new THREE.MeshStandardMaterial({ color: 0xe8eef0, metalness: .9, roughness: .2 }));
    group.add(orb2);
    /* particles */
    var N = lowEnd ? 260 : 700, pos = new Float32Array(N * 3);
    for (var i = 0; i < N; i++) {
      var rad = 4.5 + Math.random() * 7, th = Math.random() * Math.PI * 2, ph = Math.acos(2 * Math.random() - 1);
      pos[i * 3] = rad * Math.sin(ph) * Math.cos(th);
      pos[i * 3 + 1] = rad * Math.cos(ph) * .7;
      pos[i * 3 + 2] = rad * Math.sin(ph) * Math.sin(th) - 2;
    }
    var pg = new THREE.BufferGeometry();
    pg.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    var particles = new THREE.Points(pg, new THREE.PointsMaterial({
      color: 0x7dffb0, size: .045, transparent: true, opacity: .65 }));
    sc.add(particles);
    /* reflective floor glow */
    var floor = new THREE.Mesh(
      new THREE.CircleGeometry(4.4, 48),
      new THREE.MeshBasicMaterial({ color: 0x17c964, transparent: true, opacity: .1 }));
    floor.rotation.x = -Math.PI / 2; floor.position.y = -3.1; sc.add(floor);

    group.position.set(2.4, .55, 0);
    var mx = 0, my = 0, tx = 0, ty = 0;
    addEventListener("pointermove", function (e) {
      tx = (e.clientX / innerWidth - .5) * 2; ty = (e.clientY / innerHeight - .5) * 2;
    }, { passive: true });
    addEventListener("deviceorientation", function (e) {
      if (e.gamma != null) { tx = Math.max(-1, Math.min(1, e.gamma / 28)); ty = Math.max(-1, Math.min(1, (e.beta - 45) / 28)); }
    }, { passive: true });

    function resize() {
      var w = innerWidth, h = innerHeight;
      renderer.setSize(w, h, false);
      cam.aspect = w / h; cam.updateProjectionMatrix();
      group.position.x = w < 720 ? 0 : 2.4;
      group.position.y = w < 720 ? 1.7 : .55;
      var sc2 = w < 720 ? .72 : 1; group.scale.set(sc2, sc2, sc2);
    }
    addEventListener("resize", resize); resize();

    var running = true, t0 = performance.now();
    document.addEventListener("visibilitychange", function () {
      running = !document.hidden;
      if (running) requestAnimationFrame(frame);
    });
    function frame(now) {
      if (!running) return;
      var t = (now - t0) / 1000;
      mx += (tx - mx) * .045; my += (ty - my) * .045;
      core.rotation.y = t * .35; core.rotation.x = Math.sin(t * .4) * .22;
      wire.rotation.y = -t * .22; wire.rotation.z = t * .1;
      tip.rotation.y = t * .35;
      rings.forEach(function (r, i) { r.rotation.z = t * (.16 + i * .07) * (i % 2 ? -1 : 1); });
      orb.position.set(Math.cos(t * .8) * 3.15, Math.sin(t * 1.3) * .9, Math.sin(t * .8) * 3.15);
      orb2.position.set(Math.cos(-t * .55) * 2.6, Math.cos(t * 1.1) * .7, Math.sin(-t * .55) * 2.6);
      particles.rotation.y = t * .03;
      group.position.y += ((innerWidth < 720 ? 1.7 : .55) + Math.sin(t * .9) * .16 - group.position.y) * .06;
      group.rotation.y = mx * .38; group.rotation.x = my * .24;
      cam.position.x = mx * .7; cam.position.y = .4 - my * .5; cam.lookAt(0, .2, 0);
      renderer.render(sc, cam);
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }
})();
