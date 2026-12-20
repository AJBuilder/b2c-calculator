/* global Recognizer, CityRecognition, RecognitionView, cityGridImage, showScore */
const recognizer = new Recognizer();
let recognitionView = null;
const RESULT_HOLD_MS = 1200; // How long the detected tiles stay up before the score screen.

window.addEventListener("DOMContentLoaded", () => {

    // Start with only the photo/manual entry view.
    document.getElementById("score-area").hidden = true;

    // District Collapsible Element
    document.getElementById("district-collapsible").addEventListener("click", (event) => {
        event.preventDefault();
        const dropdowns = document.getElementById("district-scoring");
        if (dropdowns.style.display === "block"){
            dropdowns.style.display = "none"
        } else {
            dropdowns.style.display = "block"
        }
    });

    const imageInput = document.getElementById("image-input");

    // Start loading the recognizer (OpenCV.js) while the photo is being taken.
    imageInput.addEventListener("click", () => recognizer.start().catch(() => {}));

    // Display Image after taken
    imageInput.addEventListener("change", function(event) {
        const file = event.target.files[0]; // Get the uploaded file
        if (file) {
            recognizer.start().catch(() => {});
            const reader = new FileReader();
            reader.onload = function(e) {
                const imageLabel = document.getElementById("image-input-label");
                imageLabel.style.backgroundImage = "none"; // Remove the camera icon
                imageLabel.style.height = "90vw"; // Resize the photo to be bigger than the camera icon was
                imageLabel.style.width = "90vw";
                imageLabel.innerHTML = `<img src="${e.target.result}" alt="Uploaded Image">`;
                document.getElementById("image-submit").style.backgroundColor = "red";
            };
            reader.readAsDataURL(file);
        }
    });

    document.getElementById("image-form").addEventListener("submit", async (event) => {
        event.preventDefault();
        const file = imageInput.files[0];
        if (event.submitter && event.submitter.id === "manual-mode" || !file) {
            // Manual entry (or Score City with no photo): start from an empty city.
            showScoreArea(CityRecognition.emptyCity());
            return;
        }

        showLoader();
        try {
            const { grid, oriented, layout } = await recognizer.recognize(file, updateLoader, (step) => recognitionView.step(step));
            await new Promise(resolve => setTimeout(resolve, RESULT_HOLD_MS));
            showScoreArea(grid, null, cityGridImage(oriented, layout));
        } catch (err) {
            console.error(err);
            showScoreArea(CityRecognition.emptyCity(),
                `${err.message} Fill in the city by tapping the tiles below, or go back and try another photo.`);
        } finally {
            hideLoader();
        }
    });

    // The phone's back button returns to the photo view.
    window.addEventListener("popstate", () => location.reload());
});

function showScoreArea(cityTiles, errorMessage, photoUrl){
    document.getElementById("image-upload").hidden = true;
    document.getElementById("score-area").hidden = false;
    document.getElementById("back-btn").hidden = false;
    const error = document.getElementById("recognition-error");
    error.textContent = errorMessage || "";
    error.hidden = !errorMessage;
    history.pushState({ scored: true }, "");
    // Show the detected tiles over the photo of the city.
    const table = document.getElementById("city-board-tiles");
    table.classList.toggle("with-photo", Boolean(photoUrl));
    table.style.backgroundImage = photoUrl ? `url("${photoUrl}")` : "";
    showScore(cityTiles);
}

function showLoader(){
    if (!recognitionView) recognitionView = new RecognitionView(document.getElementById('loader-canvas'));
    recognitionView.reset();
    updateLoader(0, "Starting...");
    document.getElementById('loader-background').style.display = 'block';
    document.getElementById('loader').style.display = 'block';
}

function hideLoader(){
    if (recognitionView) recognitionView.reset();
    document.getElementById('loader-background').style.display = 'none';
    document.getElementById('loader').style.display = 'none';
}

function updateLoader(ratio, message){
    const percent = Math.round(ratio * 100);
    document.getElementById('loader-message').textContent = message;
    document.getElementById('loader-bar').style.width = `${percent}%`;
    document.getElementById('loader-percent').textContent = `${percent}%`;
    document.getElementById('loader').setAttribute('aria-valuenow', percent);
}

// Cache the app on the device for fast repeat visits and offline use.
if ("serviceWorker" in navigator && location.protocol !== "file:") {
    window.addEventListener("load", () => {
        navigator.serviceWorker.register("sw.js").catch(err => console.warn("Service worker not registered:", err));
    });
}
