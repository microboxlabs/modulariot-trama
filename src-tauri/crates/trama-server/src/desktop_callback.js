function desktopReturn(search, target) {
  var query = new URLSearchParams(search);
  var out = new URLSearchParams();
  ["code", "state", "error", "error_description"].forEach(function (key) {
    var value = query.get(key);
    if (value && value.length <= 2048) out.set(key, value);
  });
  if (!out.has("state") || !(out.has("code") || out.has("error"))) return null;
  return target + "?" + out.toString();
}

if (typeof document !== "undefined") {
  var main = document.querySelector("main");
  var link = desktopReturn(location.search, main.dataset.target);
  history.replaceState(null, "", location.pathname);
  if (link) {
    var open = document.getElementById("open");
    open.href = link;
    open.hidden = false;
    location.href = link;
    setTimeout(function () {
      document.getElementById("note").textContent = "Ya puedes cerrar esta pestaña.";
    }, 1500);
  } else {
    document.querySelector("h1").textContent = "Trama";
    document.getElementById("note").textContent = "No hay un inicio de sesión para completar.";
  }
}
