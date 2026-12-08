'use strict';

document.addEventListener('DOMContentLoaded', function () {
    const searchSections = document.querySelectorAll('[data-vendor-search]');

    searchSections.forEach(function (section) {
        const input = section.querySelector('[data-search-input]');
        const clearButton = section.querySelector('[data-search-clear]');
        const count = section.querySelector('[data-search-count]');
        const emptyMessage = section.querySelector('[data-search-empty]');
        const rows = Array.from(section.querySelectorAll('[data-search-row]'));

        if (!input || !rows.length) {
            return;
        }

        const total = rows.length;
        const label = section.closest('.vendor-orders-page') ? 'orders' : 'products';

        function filterRows() {
            const query = input.value
                .trim()
                .toLocaleLowerCase();

            let visible = 0;

            rows.forEach(function (row) {
                const searchableText = (row.dataset.search || '')
                    .toLocaleLowerCase();

                const matches = !query || searchableText.includes(query);

                row.hidden = !matches;

                if (matches) {
                    visible++;
                }
            });

            if (count) {
                count.textContent = query
                    ? 'Showing ' + visible + ' of ' + total + ' ' + label
                    : 'Showing all ' + total + ' ' + label;
            }

            if (emptyMessage) {
                emptyMessage.hidden = visible !== 0;
            }

            if (clearButton) {
                clearButton.hidden = query.length === 0;
            }
        }

        input.addEventListener('input', filterRows);

        if (clearButton) {
            clearButton.addEventListener('click', function () {
                input.value = '';
                filterRows();
                input.focus();
            });
        }

        filterRows();
    });
});